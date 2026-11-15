'use strict';
/**
 * extract/api-extract.js —— mtop API 响应深度扫描（最高优先级提取层）
 *
 * 思路：不硬编码闲鱼接口的具体路径/字段名（会随版本漂移），而是对拦截到的
 * 任意 mtop JSON 做递归深度扫描，寻找"长得像商品卡片"的节点：
 *   有 id 字段（纯数字长 id）+ title 字段（长度达标）+ 价格字段（数字或可解析字符串）。
 * URL 模式由 config.extract.api.urlPattern 控制（默认 "mtop"）。
 */

const ID_KEYS = ['itemId', 'id'];
const TITLE_KEYS = ['title', 'itemTitle'];
const PRICE_KEYS = ['soldPrice', 'price', 'viewPrice', 'priceInfo', 'sellPrice'];

function toNumber(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const f = parseFloat(v.replace(/[^0-9.]/g, ''));
    return Number.isFinite(f) ? f : null;
  }
  return null;
}

/** 价格字段可能是标量，也可能是嵌套对象 {price: "...", priceTitle: "¥100"} */
function findPrice(node) {
  for (const k of PRICE_KEYS) {
    const v = node[k];
    if (v == null) continue;
    const n = toNumber(v);
    if (n != null) return n;
    if (typeof v === 'object') {
      for (const k2 of ['price', 'sellPrice', 'value', 'amount']) {
        const n2 = toNumber(v[k2]);
        if (n2 != null) return n2;
      }
    }
  }
  return null;
}

/**
 * 深度扫描 JSON，返回候选商品 [{itemId, title, price}]（不含 url，由上层补全）
 * @param {*} json 任意已解析的 mtop 响应体
 * @param {object} lim { titleMinLength, maxItems, maxDepth }
 */
function deepScanItems(json, lim) {
  lim = lim || {};
  const minLen = lim.titleMinLength || 6;
  const maxItems = lim.maxItems || 200;
  const maxDepth = lim.maxDepth || 14;
  const items = [];
  const seen = new Set();

  const visit = (node, depth) => {
    if (depth > maxDepth || items.length >= maxItems) return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n, depth + 1);
      return;
    }
    if (!node || typeof node !== 'object') return;

    let id = null;
    for (const k of ID_KEYS) {
      const v = node[k];
      if (v == null) continue;
      const s = String(v);
      if (/^\d{6,}$/.test(s)) { id = s; break; } // 商品 id 是长纯数字，滤掉"消息/用户"等短 id
    }

    if (id && !seen.has(id)) {
      let title = null;
      for (const k of TITLE_KEYS) {
        const v = node[k];
        if (typeof v === 'string' && v.trim().length >= minLen) { title = v; break; }
      }
      if (title != null) {
        const price = findPrice(node);
        if (price != null && price > 0) {
          seen.add(id);
          items.push({ itemId: id, title: title.replace(/\s+/g, ' ').trim().slice(0, 80), price });
          return; // 命中商品节点后不再下钻
        }
      }
    }

    for (const v of Object.values(node)) visit(v, depth + 1);
  };

  visit(json, 0);
  return items;
}

/**
 * 解析 mtop 响应体：支持纯 JSON 与 JSONP 包装（mtopjsonp3({...})）
 * @returns {object|null}
 */
function parseMtopBody(body) {
  const s = String(body || '').trim();
  if (!s) return null;
  if (s.startsWith('{') || s.startsWith('[')) {
    try { return JSON.parse(s); } catch (_) { return null; }
  }
  const m = s.match(/^[^(]*\((.*)\);?\s*$/s);
  if (m) {
    try { return JSON.parse(m[1]); } catch (_) { return null; }
  }
  return null;
}

export { deepScanItems, parseMtopBody, findPrice, toNumber };
