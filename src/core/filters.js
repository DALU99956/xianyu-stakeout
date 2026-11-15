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

export { matchesSpec, tokenRegex };
