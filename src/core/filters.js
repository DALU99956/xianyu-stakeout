'use strict';
/**
 * core/filters.js —— 规格硬匹配（mustInclude / mustExclude）
 * 从原 parser.js 拆出，逻辑零改动。
 */

/**
 * 词 → 边界安全正则：字符之间允许任意空白（容忍换行/空格把 24G 拆成 2 4G），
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

/**
 * 关键词与商品标题的相关度（0~1）。
 *
 * 为什么需要：登录失效时闲鱼不会报错，而是把搜索结果降级成「推荐流」——
 * 搜 mac mini 却返回菠萝蜜果干、ZARA 夹克（真机实测过）。此时抓取数依然正常，
 * 靠"连续 0 商品"根本发现不了，必须按标题相关度识别。
 *
 * 匹配策略：关键词按空格/连字符拆词，任一长度达标的词出现在标题或描述里即算相关。
 * 纯数字短词（如 iPhone 17 里的 17）排除，避免大量误命中。
 */
function relevanceRatio(items, keyword) {
  const norm = s => String(s || '').toLowerCase().replace(/[\s\-_/]+/g, '');
  const words = String(keyword || '').toLowerCase()
    .split(/[\s\-_/]+/)
    .filter(w => w.length >= 3 || (w.length >= 2 && !/^\d+$/.test(w)));
  if (!words.length || !items || !items.length) return 1;
  const probes = words.map(norm);
  let hit = 0;
  for (const it of items) {
    const text = norm(it.title) + ' ' + norm(it.description || '');
    if (probes.some(w => w && text.includes(w))) hit += 1;
  }
  return hit / items.length;
}

export { matchesSpec, tokenRegex, relevanceRatio };
