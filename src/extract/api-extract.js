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
    // 严格校验：清洗后必须形如 "123" / "123.45"，防 "1.2.3"（版本号）之类被 parseFloat 误读成 1.2
    const cleaned = v.replace(/[^0-9.]/g, '');
    if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
    const f = parseFloat(cleaned);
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
 * 深度扫描 JSON，返回候选商品 [{itemId, title, price, description, sellerNick}]
 * （url 由上层补全）
 *
 * 关键：闲鱼 pc.search 响应里 exContent.title 是「标题+完整描述」的换行长文本，
 * exContent.userNickName 是卖家昵称。把它们一并带出，后续的"优惠券引流/回收"
 * 特征词过滤可以在 API 层零成本完成，不用再进商品详情页。
 *
 * @param {*} json 任意已解析的 mtop 响应体
 * @param {object} lim { titleMinLength, maxItems, maxDepth }
 */
/** 从 exContent.fishTags 提取标签文本（发布时间 / 想要人数 / 信用 / 服务保障） */
function extractTags(ex) {
  const out = [];
  const ft = ex && ex.fishTags;
  if (!ft || typeof ft !== 'object') return out;
  for (const grp of Object.values(ft)) {
    const list = grp && grp.tagList;
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      const d = (t && t.data) || {};
      const txt = d.content || d.text || d.title;
      if (typeof txt === 'string' && txt.trim()) out.push(txt.trim().slice(0, 20));
    }
  }
  return out.slice(0, 8);
}

/** "15分钟前发布" / "1小时前发布" → 上架分钟数（排序、抢新用）；解析不出返回 null */
function parsePostedMinutes(tags) {
  for (const t of tags || []) {
    let m;
    if (/刚刚/.test(t)) return 0;
    if ((m = t.match(/^(\d+)\s*秒前/))) return Math.floor(+m[1] / 60);
    if ((m = t.match(/^(\d+)\s*分钟前/))) return +m[1];
    if ((m = t.match(/^(\d+)\s*小时前/))) return +m[1] * 60;
    if ((m = t.match(/^(\d+)\s*天前/))) return +m[1] * 1440;
  }
  return null;
}

/** "3人想要" → 3 */
function parseWantCount(tags) {
  for (const t of tags || []) {
    const m = t.match(/^(\d+)\s*人想要/);
    if (m) return +m[1];
  }
  return null;
}

function deepScanItems(json, lim) {
  lim = lim || {};
  const minLen = lim.titleMinLength || 6;
  const maxItems = lim.maxItems || 200;
  const maxDepth = lim.maxDepth || 14;
  const items = [];
  const seen = new Set();
  const visited = new Set(); // 循环引用防护（2026-11-23 审查 P2-14）

  // 从当前商品节点的"兄弟上下文"里找 exContent —— 扫描时记录最近的包含 exContent 的节点。
  // ctx 带深度戳：exContent 所属节点与商品节点距离过远（>6 层）视为跨卡片传染，丢弃
  // （2026-11-23 审查 P1-4：防止 A 商品的描述/卖家昵称贴到 B 商品上造成误杀）
  const CTX_MAX_HOP = 6;
  const visit = (node, depth, ctx) => {
    if (depth > maxDepth || items.length >= maxItems) return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n, depth + 1, ctx); // 兄弟分支不继承彼此的 ctx
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return; // 环防护
    visited.add(node);

    // 商品卡片结构：{data:{item:{main:{exContent:{title, userNickName, fishTags, area}, detailParams:{...}}}}}}
    const ownEx = node.exContent && typeof node.exContent === 'object' ? node.exContent : null;
    const tags = ownEx ? extractTags(ownEx) : [];
    const nextCtx = ownEx
      ? {
        description: ownEx.title || '',
        sellerNick: ownEx.userNickName || '',
        area: ownEx.area || '',
        tags,
        postedMinutes: parsePostedMinutes(tags),
        wantCount: parseWantCount(tags),
        depth, // ctx 出处深度
      }
      : ctx;

    let id = null;
    for (const k of ID_KEYS) {
      const v = node[k];
      if (v == null) continue;
      const s = String(v);
      // ≥8 位纯数字才视为商品 id（收紧自 6 位：滤掉活动 id/类目 id/店铺 id 等，2026-11-23 审查 P2-14）
      if (/^\d{8,}$/.test(s)) { id = s; break; }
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
          // ctx 距离校验：exContent 出处太远 = 跨卡片污染，退回空 ctx（宁缺勿错）
          const ctxOk = ctx && typeof ctx.depth === 'number' && (depth - ctx.depth) <= CTX_MAX_HOP;
          const useCtx = ctxOk ? ctx : { description: '', sellerNick: '', area: '', tags: [], postedMinutes: null, wantCount: null };
          const fullText = typeof useCtx.description === 'string' ? useCtx.description : '';
          // 标题 = 第一行（描述可能跟在换行后）；完整描述保留供特征词过滤
          const firstLine = fullText.split('\n')[0] || title;
          items.push({
            itemId: id,
            title: (firstLine.trim().length >= minLen ? firstLine : title).replace(/\s+/g, ' ').trim().slice(0, 120),
            price,
            description: fullText.replace(/\s+/g, ' ').trim().slice(0, 500),
            sellerNick: useCtx.sellerNick || '',
            area: useCtx.area || '',
            tags: useCtx.tags || [],
            postedMinutes: useCtx.postedMinutes ?? null,
            wantCount: useCtx.wantCount ?? null,
          });
          return; // 命中商品节点后不再下钻
        }
      }
    }

    for (const v of Object.values(node)) visit(v, depth + 1, nextCtx);
  };

  visit(json, 0, { description: '', sellerNick: '', area: '', tags: [], postedMinutes: null, wantCount: null });
  return items;
}

/**
 * 解析 mtop 响应体：支持纯 JSON 与 JSONP 包装（mtopjsonp3({...})）
 * @returns {object|null}
 */
function parseMtopBody(body) {
  if (body && typeof body === 'object') return body; // 调用方已解析，直接透传
  const s = String(body || '').trim();
  if (!s) return null;
  if (s.startsWith('{') || s.startsWith('[')) {
    try { return JSON.parse(s); } catch (_) { return null; }
  }
  // JSONP：取首个 "(" 与末个 ")" 之间内容（贪心正则在回调名/payload 含括号时更脆弱）
  const open = s.indexOf('(');
  const close = s.lastIndexOf(')');
  if (open > 0 && close > open) {
    try { return JSON.parse(s.slice(open + 1, close).replace(/;\s*$/, '')); } catch (_) { return null; }
  }
  return null;
}

export { deepScanItems, parseMtopBody, findPrice, toNumber };
