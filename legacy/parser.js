'use strict';
/**
 * parser.js —— 语义快照 → 结构化商品列表
 *
 * 双模式解析，规则集中在 config.extract：
 *
 * 模式A（ego 语义快照，实测 goofish 格式，2026-11-15）：
 *   anchor [ref=502, loc=href:/item?id=1098509240367&..., url=https://...]
 *     text "急出！闲置个人未拆封戴森HD15吹风机..."
 *     text "全新" / text "dyson/戴森"
 *     text "¥" / text "63"        ← 价格拆成两个节点
 *     text "513人想要" / text "上海"
 *   解析：定位 url 含 /item?id= 的 anchor 行 → 取同级缩进块 →
 *   价格 = "¥"+"数字" 两节点组合或单节点 → 标题 = 块内最长文本节点（剔除噪音）。
 *
 * 模式B（通用文本兜底，含 "text ||| href" 的 DOM 提取行）：
 *   URL 锚点切块 + 价格/标题就近提取。
 */

const EXTRACT_DEFAULTS = {
  priceRegex: '(?:¥|￥|￥|价格\\s*)\\s*([0-9]+(?:\\.[0-9]{1,2})?)',
  itemIdRegex: '[?&]id=([0-9]+)',
  urlRegex: "https?://[^\\s\"'<>]+",
  titleMinLength: 6,
  titleMaxLength: 120,
  blockWindowSize: 260,
  domAnchorHrefRegex: 'id=',
  titleNoiseWords: ['人想要', '回复超快', '包邮', '秒杀', '猜你喜欢', '广告'],
};

const ANCHOR_RE = /^(\s*)anchor \[[^\]]*url=(https?:\/\/[^\s\]]*)/;
const EGO_ITEM_URL_RE = /item\?id=(\d+)/;

function stableHash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return 'hash' + h.toString(36);
}

function normalizeSnapshot(snap) {
  if (typeof snap === 'string') return snap;
  if (snap && typeof snap.text === 'string') return snap.text;
  if (Array.isArray(snap)) {
    return snap.map(r => (r && typeof r === 'object')
      ? `${r.text || ''}${r.href ? ' ||| ' + r.href : ''}`
      : String(r)).join('\n');
  }
  return String(snap || '');
}

function parseSnapshot(snap, cfg, meta) {
  meta = meta || {};
  const ex = Object.assign({}, EXTRACT_DEFAULTS, (cfg && cfg.extract) || {});
  const text = normalizeSnapshot(snap);
  // ego 快照（含 anchor [.. url=..] 行）走模式A，否则走模式B
  if (/^\s*anchor \[.*url=/m.test(text)) return parseEgoSnapshot(text, ex, meta);
  return parseGenericSnapshot(text, ex, meta);
}

/* ================= 模式A：ego 语义快照 ================= */

function parseEgoSnapshot(text, ex, meta) {
  const lines = text.split('\n');
  const items = [];
  const seenIds = new Set();

  // 1. 找出所有商品 anchor 行（url 含 /item?id=）
  const anchors = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(ANCHOR_RE);
    if (!m) continue;
    const idM = m[2].match(EGO_ITEM_URL_RE) || (m[2].match(/\?id=(\d+)/) || [])[1];
    if (!idM) continue;
    anchors.push({ index: i, indent: m[1].length, itemId: idM[1], url: m[2] });
  }

  // 2. 每个 anchor 取块：到下一个同缩进或更浅的 anchor 行为止
  for (let a = 0; a < anchors.length; a++) {
    const { index, indent, itemId, url } = anchors[a];
    if (seenIds.has(itemId)) continue;
    let end = lines.length;
    for (let j = index + 1; j < lines.length; j++) {
      const lm = lines[j].match(ANCHOR_RE);
      if (lm && lm[1].length <= indent) { end = j; break; }
    }
    const blockLines = lines.slice(index, end);

    const price = extractEgoPrice(blockLines, ex);
    if (price == null || !Number.isFinite(price)) continue;
    const title = extractEgoTitle(blockLines, ex);
    if (!title) continue;

    seenIds.add(itemId);
    items.push({ itemId, title, price, url, page: meta.page ?? null, taskId: meta.taskId ?? null });
  }
  return items;
}

/** 价格：ego 快照里常拆成 text "¥" + text "63" 两节点；也兼容单节点 text "¥63" */
function extractEgoPrice(blockLines, ex) {
  const joined = blockLines.join('\n');
  const single = joined.match(/text "(?:¥|￥|￥)\s*([0-9]+(?:\.[0-9]+)?)"/);
  if (single) return parseFloat(single[1]);
  const split = joined.match(/text "(?:¥|￥|￥)"\s*\n\s*text "?([0-9]+(?:\.[0-9]+)?)"?/);
  if (split) return parseFloat(split[1]);
  return null;
}

/** 标题：块内最长的非噪音 text 节点（商品描述即标题，是最长文本） */
function extractEgoTitle(blockLines, ex) {
  const texts = [];
  for (const line of blockLines) {
    const m = line.match(/text "([^"]+)"/);
    if (m) texts.push(m[1]);
  }
  const usable = texts
    .map(t => t.replace(/^[\s?？￼\uFFFC*]+/, '').replace(/\s+/g, ' ').trim()) // 去掉快照杂字符
    .filter(t => t.length >= ex.titleMinLength && t.length <= ex.titleMaxLength)
    .filter(t => !(ex.titleNoiseWords || []).some(w => t.includes(w)))
    .sort((a, b) => b.length - a.length);
  return usable[0] ? usable[0].slice(0, 60).trim() : null;
}

/* ================= 模式B：通用文本兜底 ================= */

function parseGenericSnapshot(text, ex, meta) {
  const items = [];
  const seenIds = new Set();
  const urlRe = new RegExp(ex.urlRegex, 'g');
  const idRe = new RegExp(ex.itemIdRegex);
  const priceRe = new RegExp(ex.priceRegex);
  const priceGlobalRe = new RegExp(ex.priceRegex, 'g');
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

/* ================= 规格硬匹配（mustInclude / mustExclude） ================= */

/**
 * 词 → 边界安全正则：字符之间允许任意空白（容忍快照换行把 256G 拆成 25 6G），
 * 词首前面不能是数字（防 24 命中 2024），词尾后面不能是数字；
 * 字母不受限（24G 可命中 24GB，语义正确）。
 */
function tokenRegex(token) {
  const chars = String(token).replace(/\s+/g, '').split('')
    .map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp('(?<![0-9])' + chars.join('\\s*') + '(?![0-9])', 'i');
}

/**
 * 规格硬匹配：标题必须含 mustInclude 至少一词（配置了的话），且不含任何 mustExclude 词。
 * 排除词优先（先判排除再判必含）。返回 { ok, reason }
 */
function matchesSpec(title, task) {
  const inc = (task && task.mustInclude) || [];
  const exc = (task && task.mustExclude) || [];
  if (!inc.length && !exc.length) return { ok: true, reason: '' };
  const t = String(title || '').replace(/＋/g, '+');
  for (const w of exc) {
    if (w && tokenRegex(w).test(t)) return { ok: false, reason: '命中排除词 ' + w };
  }
  if (inc.length) {
    const hit = inc.find(w => w && tokenRegex(w).test(t));
    if (!hit) return { ok: false, reason: '缺必含词' };
  }
  return { ok: true, reason: '' };
}

export { parseSnapshot, normalizeSnapshot, matchesSpec };
