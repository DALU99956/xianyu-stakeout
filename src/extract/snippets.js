'use strict';
/**
 * extract/snippets.js —— 浏览器内执行的提取脚本（page.evaluate 传入的函数）
 *
 * 反检测纪律（Patchright）：
 * - 全部为"被动读取 DOM"的纯函数，不注入变量、不覆写原型、不碰 console；
 * - 默认运行在 isolated execution context（patchright evaluate 默认行为），
 *   页面 JS 感知不到我们，document 是共享的。
 */

/** ① 结构化提取：搜索页商品卡片 → [{itemId, title, price, url}] */
function DOM_SEARCH_STRUCTURED(ex) {
  ex = ex || {};
  const idRe = new RegExp(ex.itemIdRegex || '[?&]id=([0-9]+)');
  const priceRe = new RegExp(ex.priceRegex || '(?:¥|￥)\\s*([0-9]+(?:\\.[0-9]{1,2})?)');
  const hasPriceSign = /(?:¥|￥)/;
  const noise = ex.titleNoiseWords || [];
  const minLen = ex.titleMinLength || 6;
  const out = [];
  const seen = new Set();

  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.href || '';
    const m = href.match(idRe);
    if (!m || seen.has(m[1])) continue;

    // 定位商品卡片容器：从 anchor 向上最多 4 层，取第一个"含价格符号且文本足够"的祖先
    let card = a;
    let text = '';
    for (let up = 0; up < 4 && card.parentElement; up++) {
      card = card.parentElement;
      const t = (card.innerText || '').trim();
      if (t.length >= 8 && hasPriceSign.test(t)) { text = t; break; }
    }
    if (!text) text = (a.innerText || '').trim();

    const pm = text.match(priceRe);
    if (!pm) continue;
    const price = parseFloat(pm[1]);
    if (!Number.isFinite(price)) continue;

    // 标题 = 卡片内最长且非噪音的行
    let title = '';
    for (const line of text.split('\n').map(s => s.trim()).filter(Boolean)) {
      if (noise.some(w => line.includes(w))) continue;
      const clean = line.replace(priceRe, '').trim();
      if (clean.length < minLen || clean.length <= title.length) continue;
      title = clean;
    }
    if (!title) continue;

    seen.add(m[1]);
    out.push({ itemId: m[1], title: title.slice(0, 80), price, url: href });
    if (out.length >= 120) break;
  }
  return out;
}

/** ② 文本行兜底：可见文本+链接 → "text ||| href" 行（交给 snapshot-parser 模式B解析） */
function DOM_TEXT_LINES() {
  const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  let node;
  while ((node = walker.nextNode())) {
    const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length < 2 || seen.has(text)) continue;
    const el = node.parentElement;
    if (!el) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const a = el.closest('a[href]');
    const href = a ? a.href : '';
    out.push(href ? text + ' ||| ' + href : text);
    seen.add(text);
    if (out.length > 4000) break;
  }
  return out.join('\n');
}

/** 页面纯文本（登录态/风控关键词检测用，最轻量） */
function BODY_TEXT() {
  return document.body ? document.body.innerText : '';
}

/** 关闭营销/登录引导弹窗：先点可见的小尺寸关闭图标，返回点击数 */
function DISMISS_OVERLAYS() {
  let closed = 0;
  const sels = ['[class*="close" i]', '[aria-label*="close" i]', '[class*="Close"]'];
  for (const sel of sels) {
    let els;
    try { els = document.querySelectorAll(sel); } catch (_) { continue; }
    for (const el of els) {
      const r = el.getBoundingClientRect();
      // 只点"小尺寸关闭图标"（弹窗右上角 ×），避免误点页面大按钮
      if (r.width > 0 && r.width <= 44 && r.height <= 44) {
        try { el.click(); closed++; } catch (_) {}
      }
    }
  }
  return closed;
}

/** 翻页：定位页码指示器（"N / M"）所在分页器，点击其后的下一页按钮 */
function NEXT_PAGE_SNIPPET() {
  const indicators = [...document.querySelectorAll('*')].filter(
    el => el.children.length === 0 && /^\s*\d+\s*\/\s*\d+\s*$/.test(el.textContent || '')
  );
  if (!indicators.length) return 'no-pager';
  let scope = indicators[0].parentElement;
  for (let i = 0; i < 3 && scope; i++) {
    const btns = [...scope.querySelectorAll('button')];
    if (btns.length >= 2) {
      const next = btns[btns.length - 1];
      const disabled = next.disabled || next.getAttribute('aria-disabled') === 'true' ||
        /disabled/i.test(next.className || '');
      if (disabled) return 'last-page';
      next.click();
      return 'clicked';
    }
    scope = scope.parentElement;
  }
  return 'no-buttons';
}

/** 详情页卖家信息：找匹配 sellerLinkRegex 的主页链接 + 昵称 → {href, text} */
function SELLER_INFO_SNIPPET(pattern) {
  const re = new RegExp(pattern, 'i');
  let fallback = null;
  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.href || '';
    if (!re.test(href)) continue;
    const text = (a.innerText || '').replace(/\s+/g, ' ').trim();
    if (text && text.length >= 2 && text.length <= 30) return { href, text };
    if (!fallback) fallback = { href, text };
  }
  return fallback || { href: '', text: '' };
}

export { DOM_SEARCH_STRUCTURED, DOM_TEXT_LINES, BODY_TEXT, DISMISS_OVERLAYS, NEXT_PAGE_SNIPPET, SELLER_INFO_SNIPPET };
