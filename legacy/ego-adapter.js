'use strict';
/**
 * ego-adapter.js —— ego-browser 调用隔离层（已按官方 skill 指南 v2.2.1 校准）
 *
 * 真实 API（来自 ego-browser skill 指南，已验证）：
 * - TaskSpace：taskSpace(idOrName) / listTaskSpaces() / claimTaskSpace(id) /
 *   takeOverTaskSpace(id) —— 全部为运行时全局 helper
 * - task.pages() / task.newPage() / task.page(label) / task.handOff()
 * - page.goto(url) / page.waitForLoadState() / page.waitForTimeout(ms) / page.url()
 * - page.snapshot({ scope: "full_page" }) —— 语义快照（无障碍树文本，含链接）
 * - page.evaluate(fnOrString, argument) —— 页面上下文执行 JS
 *
 * 设计原则：所有 ego 调用集中在本文件；TaskSpace 按名字复用，
 * 计划任务每轮复用同一空间，不创建新空间、不 finish（保持登录态和页面）。
 */

const SPACE_NAME = 'xianyu-stakeout';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function randomBetween([min, max]) {
  return Math.floor(min + Math.random() * (max - min));
}

/** 页面内 DOM 语义快照兜底脚本：收集可见文本+链接，输出 "text ||| href" 行 */
const DOM_SNAPSHOT_SNIPPET = String.raw`(() => {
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
})()`;

/** 商品链接 DOM 提取兜底脚本：所有 href 含商品 id 的 <a>（规则：cfg.extract.domAnchorHrefRegex） */
function domAnchorSnippet(hrefPattern) {
  return String.raw`(() => {
    const re = new RegExp(${JSON.stringify(hrefPattern)});
    const out = [];
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.href || '';
      if (!re.test(href)) continue;
      const text = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      out.push(text + ' ||| ' + href);
      if (out.length > 200) break;
    }
    return out.join('\n');
  })()`;
}

/** 翻页脚本：定位页码指示器（"N / M"）所在分页器，点击其后的下一页按钮 */
const NEXT_PAGE_SNIPPET = String.raw`(() => {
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
})()`;

class EgoAdapter {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    const g = globalThis;
    const need = ['taskSpace', 'listTaskSpaces'];
    for (const n of need) {
      if (typeof g[n] !== 'function') {
        throw new Error(`ego 运行时缺少全局 helper「${n}」。请确认脚本由 ego-browser nodejs 运行（而非普通 node）。`);
      }
    }
    this.g = g;
    this.task = null;   // TaskSpace 句柄
    this.page = null;   // 主 Page（复用 p1）
    this.capabilities = { taskSpace: true, listTaskSpaces: true, snapshot: 'page.snapshot(full_page)', evaluate: true };
  }

  /** 找到或创建命名 TaskSpace；旧空间失效（被结束/接管失败）时自动开新空间自愈 */
  async openSpace() {
    const g = this.g;
    this.task = null;
    this.page = null;
    const spaces = await g.listTaskSpaces();
    const entry = (spaces || []).find(s => s.name === SPACE_NAME);
    if (entry) {
      try {
        // 注意：taskSpace(id) 返回惰性句柄，真正触碰空间是在 pages()/newPage() 时，
        // 因此恢复动作必须整体包在 try 里
        if (entry.ownership === 'agentDelegatedToUser') {
          this.task = await g.takeOverTaskSpace(entry.id);
          this.log.i(`接管用户控制的 Task Space id=${entry.id}（上次 handOff 后用户已操作）`);
        } else {
          this.task = await g.taskSpace(entry.id);
          this.log.i(`复用已有 Task Space id=${entry.id}`);
        }
        const pages = await this.task.pages();
        this.page = pages[0] ?? await this.task.newPage();
        return this.task;
      } catch (e) {
        // 空间已被 finish/结束等场景：不接管旧空间，走新建（登录态在 Profile，跨空间有效）
        this.log.w(`旧 Task Space id=${entry.id} 恢复失败（${String(e.message || e).slice(0, 120)}），自动创建新空间`);
        this.task = null;
        this.page = null;
      }
    }
    try {
      this.task = await g.taskSpace(SPACE_NAME);
    } catch (_) {
      // 同名空间存在但不可用时，用带时间戳后缀的名字兜底
      this.task = await g.taskSpace(`${SPACE_NAME}-${Date.now().toString(36)}`);
    }
    const pages = await this.task.pages();
    this.page = pages[0] ?? await this.task.newPage(); // 新空间自带 p1
    this.log.i(`已创建新 Task Space「${this.task.name || SPACE_NAME}」 id=${this.task.spaceId}`);
    return this.task;
  }

  /** 导航到搜索结果页（复用同一 Page，符合指南"goto() 复用而非新开 Page"） */
  async gotoSearch(keywords, page) {
    const kw = Array.isArray(keywords) ? keywords.join(' ') : String(keywords);
    const url = this.cfg.site.searchUrlTemplate
      .replace('{keyword}', encodeURIComponent(kw))
      .replace('{page}', String(page || 1));
    return await this.goto(url);
  }

  async goto(url) {
    await this.page.goto(url);
    await this.page.waitForLoadState(); // 默认 load
    await sleep(this.cfg.global.pageSettleMs || 2500); // 等待 SPA 渲染
    return url;
  }

  async gotoHome() {
    return await this.goto(this.cfg.site.homeUrl);
  }

  /** 点击"下一页"翻页（闲鱼网页版 URL 参数不翻页，必须点分页器）。返回 {ok, reason} */
  async gotoNextPage() {
    let result;
    try { result = await this.page.evaluate(NEXT_PAGE_SNIPPET); }
    catch (e) { return { ok: false, reason: 'evaluate 失败: ' + (e.message || e) }; }
    if (result !== 'clicked') return { ok: false, reason: String(result) };
    await this.page.waitForLoadState();
    await sleep(this.cfg.global.pageSettleMs || 2500);
    return { ok: true };
  }

  /** 语义快照：full_page 覆盖视口外内容（指南明确搜索结果可能在首屏以下） */
  async snapshotText() {
    return {
      text: String(await this.page.snapshot({ scope: 'full_page' }) || ''),
      source: 'page.snapshot(full_page)',
    };
  }

  /** DOM 兜底提取：快照解析不出商品链接时，直接从 <a href> 提取 "text ||| href" 行 */
  async domSnapshot() {
    const pattern = (this.cfg.extract && this.cfg.extract.domAnchorHrefRegex) || 'id=';
    const rows = await this.page.evaluate(domAnchorSnippet(pattern));
    return { text: String(rows || ''), source: 'page.evaluate(domAnchors)' };
  }

  /**
   * 登录态/风控检查：基于语义快照文本关键词，不碰 Cookie、不打印敏感信息。
   * 返回 { ok: true } 或 { ok: false, reason }
   */
  async checkLoginState() {
    let snap;
    try { snap = await this.snapshotText(); }
    catch (e) { return { ok: false, reason: '无法获取页面快照: ' + (e.message || e) }; }
    const text = snap.text || '';
    const wallHints = (this.cfg.login && this.cfg.login.wallTextHints) || [];
    const hit = wallHints.find(h => text.includes(h));
    if (hit) return { ok: false, reason: `检测到登录引导（关键词「${hit}」）` };
    const sliderHints = (this.cfg.risk && this.cfg.risk.sliderHints) || [];
    const slider = sliderHints.find(h => text.includes(h));
    if (slider) return { ok: false, reason: `检测到风控验证（关键词「${slider}」）` };
    return { ok: true };
  }

  /** 登录成功判定（login.js 用）：页面出现登录后特征词且无登录墙 */
  async isLoggedIn() {
    const state = await this.checkLoginState();
    if (!state.ok) return false;
    const text = (await this.snapshotText()).text || '';
    const hints = (this.cfg.login && this.cfg.login.successTextHints) || [];
    return hints.some(h => text.includes(h));
  }

  /** 登录墙/验证码：handOff 把页面交还给用户（指南规定的标准动作），之后必须结束本轮 */
  async handOff() {
    await this.task.handOff();
    this.log.i('已 handOff：页面控制权交给用户');
  }

  /**
   * 卖家背景审查第一步：在商品详情页快照里找卖家主页链接和昵称。
   * 规则集中在 cfg.sellerCheck.sellerLinkRegex（页面改版后调 config）。
   * 返回 { nickname, sellerUrl, raw }
   */
  async getSellerInfo(cfg) {
    const snap = await this.snapshotText();
    const lines = snap.text.split('\n');
    const re = new RegExp((cfg.sellerCheck && cfg.sellerCheck.sellerLinkRegex) || 'personal|shop|user', 'i');
    const skipNick = /^(宝贝|想要|留言|进店|逛逛|关注|粉丝|信用|描述|服务|物流)$/;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(\s*)anchor \[[^\]]*url=(https?:\/\/[^\s\]]*)/);
      if (!m || !re.test(m[2])) continue;
      const indent = m[1].length;
      let end = lines.length;
      for (let j = i + 1; j < lines.length; j++) {
        const lm = lines[j].match(/^(\s*)anchor \[/);
        if (lm && lm[1].length <= indent) { end = j; break; }
      }
      const texts = lines.slice(i, end)
        .map(l => { const t = l.match(/text "([^"]+)"/); return t ? t[1].trim() : ''; })
        .filter(Boolean);
      const nickname = texts.find(t => t.length >= 2 && t.length <= 30 && !skipNick.test(t));
      if (texts.length) {
        return { nickname: nickname || '', sellerUrl: m[2], raw: texts.slice(0, 8) };
      }
    }
    return { nickname: '', sellerUrl: '', raw: [] };
  }
}

export { EgoAdapter, sleep, randomBetween, DOM_SNAPSHOT_SNIPPET, domAnchorSnippet, NEXT_PAGE_SNIPPET, SPACE_NAME };
