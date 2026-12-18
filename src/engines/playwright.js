'use strict';
/**
 * engines/playwright.js —— 默认引擎：Patchright + Chromium persistent context
 *
 * 反检测配置（Patchright 官方最佳实践，全部落地）：
 *   - launchPersistentContext（真实用户 profile，登录态跨轮续期）
 *   - channel: 'chrome'（真 Chrome 而非 Chromium，TLS/字体指纹更真实）
 *   - headless: false（默认有头；headless 指纹更易暴露，如需开启见 config.engine.headless）
 *   - viewport: null（不固定视口，跟随真实窗口）
 *   - 不注入自定义 userAgent / headers / stealth 脚本（patch 自身足够）
 *
 * 数据提取三级降级链（extractItems）：
 *   ① mtop API 被动拦截（page.on('response')，纯 JSON 结构化，最稳定）
 *   ② DOM 结构化提取（DOM_SEARCH_STRUCTURED snippet）
 *   ③ "text ||| href" 文本行 → snapshot-parser 模式B（原 ego 管线兜底）
 *   三级全空 → 截图落盘，等人工排查
 *
 * Patchright 副作用备忘：Console API 被禁用（Console.enable 补丁），
 * 页面内 console 拿不到，一切调试信息必须通过 evaluate 返回值带回。
 */

import path from 'node:path';
import fs from 'node:fs';
import { EngineBase } from './base.js';
import { sleep } from '../core/util.js';
import { parseSnapshot } from '../extract/snapshot-parser.js';
import { deepScanItems, parseMtopBody } from '../extract/api-extract.js';
import {
  DOM_SEARCH_STRUCTURED, DOM_TEXT_LINES, BODY_TEXT, DISMISS_OVERLAYS,
  NEXT_PAGE_SNIPPET, SELLER_INFO_SNIPPET,
} from '../extract/snippets.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const API_CAPTURE_LIMIT = 30;   // 内存中最多缓存的 mtop 响应数
const API_BODY_LIMIT = 2e6;     // 超大响应体直接放弃（正常商品接口 < 1MB）

/** patchright 优先，playwright 容错降级（仅安装了后者时） */
async function loadChromium(log) {
  try {
    const m = await import('patchright');
    log.i('反检测引擎：patchright（webdriver 指纹已消除）');
    return m.chromium;
  } catch (_) { /* fallthrough */ }
  try {
    const m = await import('playwright');
    log.w('未安装 patchright，降级使用 playwright —— navigator.webdriver 将暴露，风控风险显著升高，建议尽快切换');
    return m.chromium;
  } catch (_) {
    throw new Error('未安装浏览器引擎依赖，请先执行：npm install（安装 patchright）');
  }
}

export class PlaywrightAdapter extends EngineBase {
  constructor(cfg, log) {
    super();
    this.cfg = cfg;
    this.log = log;
    const engineCfg = cfg.engine || {};
    this.userDataDir = engineCfg.userDataDir
      ? path.resolve(ROOT, engineCfg.userDataDir)
      : path.join(ROOT, 'user-data');
    this.channel = engineCfg.channel === undefined ? 'chrome' : engineCfg.channel;
    this.headless = !!engineCfg.headless; // 默认 false（有头，风控最佳实践）
    this.ctx = null;
    this.page = null;
    this.apiCaptures = [];   // {ts, url, json}
    this._navTs = 0;         // 最近一次导航开始时间戳（API 捕获的时间游标）
    this._closed = false;
  }

  /* ============ 会话生命周期 ============ */

  async openSpace() {
    // 会话保活：上一轮的浏览器还活着就直接复用（不重启 → 减少开关噪音 + 用户可全程观察窗口）
    if (this.ctx && this.page && !this._closed) {
      try {
        await this.page.evaluate(() => 1); // 心跳探测：页面进程是否真的还活着
        this.log.i('复用保活会话（浏览器未关闭，继续使用）');
        return;
      } catch (_) {
        this.log.i('保活会话已失效（浏览器被关闭/崩溃），重新启动');
        try { await this.ctx.close(); } catch (_) {}
        this.ctx = null;
        this.page = null;
      }
    }
    const chromium = await loadChromium(this.log);
    fs.mkdirSync(this.userDataDir, { recursive: true });
    const eng = this.cfg.engine || {};
    const opts = {
      headless: this.headless,
      viewport: null,
      // 指纹一致性：locale / 时区固定，绝不随机切换。
      // （指纹在轮次之间跳变本身就是异常信号，反而更容易被标记。）
      locale: eng.locale || 'zh-CN',
      timezoneId: eng.timezoneId || 'Asia/Shanghai',
    };

    // 浏览器通道降级链：chrome（最佳指纹）→ msedge（Windows 自带）→ 内置 Chromium
    const attempts = [];
    if (this.channel) attempts.push(this.channel);
    attempts.push('msedge', null);
    const tried = new Set();

    let lastErr = null;
    for (const ch of attempts) {
      if (tried.has(ch)) continue;
      tried.add(ch);
      try {
        this.ctx = await chromium.launchPersistentContext(
          this.userDataDir,
          ch ? { ...opts, channel: ch } : opts
        );
        this.channelUsed = ch || 'bundled-chromium';
        if (ch !== this.channel) {
          // 预期内的降级（如本机未装 Chrome → Edge）：只记日志文件，不上终端吓人
          this.log.q(`通道 ${this.channel || '默认'} 不可用，已降级为 ${this.channelUsed}`);
        }
        break;
      } catch (e) {
        lastErr = e;
        this.log.q(`通道 ${ch || 'bundled-chromium'} 启动失败（${String(e.message || e).slice(0, 80)}），尝试下一个`);
      }
    }
    if (!this.ctx) {
      throw new Error(`所有浏览器通道均启动失败：${String((lastErr && lastErr.message) || lastErr).slice(0, 200)}` +
        `（内置 Chromium 需先执行：npx patchright install chromium）`);
    }

    this.page = this.ctx.pages()[0] || await this.ctx.newPage();
    this._bindResponseListener();
    this.log.i(`浏览器会话就绪（channel=${this.channelUsed}，headless=${this.headless}，profile=${this.userDataDir}）`);
    if (this.headless) {
      this.log.w('当前为 headless 模式：反检测强度下降，若频繁触发滑块请改回有头（config.engine.headless=false）');
    }
  }

  /**
   * 被动监听 mtop 响应（快路径①）。只读响应体，不改请求、不注入、不碰 CDP Runtime。
   * JSON/JSONP 都兜住；超大/非 JSON/HTTP>=400 一律跳过。
   */
  _bindResponseListener() {
    const apiCfg = (this.cfg.extract && this.cfg.extract.api) || {};
    if (apiCfg.enabled === false) {
      this.log.i('API 拦截快路径已关闭（extract.api.enabled=false），仅用 DOM/文本提取');
      return;
    }
    const urlRe = new RegExp(apiCfg.urlPattern || 'mtop', 'i');
    const skipRe = /passport|newlogin|\/login|punish|baxia/i; // 登录/风控页 URL 可能引用接口名，防误捕获
    this.page.on('response', async resp => {
      try {
        const url = resp.url();
        if (!urlRe.test(url) || skipRe.test(url)) return;
        if (resp.status() >= 400) return;
        const ct = resp.headers()['content-type'] || '';
        if (!/json|text\/plain|javascript/i.test(ct)) return;
        const body = await resp.text();
        if (!body || body.length > API_BODY_LIMIT) return;
        const json = parseMtopBody(body);
        if (!json) return;
        this.apiCaptures.push({ ts: Date.now(), url, json });
        if (this.apiCaptures.length > API_CAPTURE_LIMIT) {
          this.apiCaptures.splice(0, this.apiCaptures.length - API_CAPTURE_LIMIT);
        }
      } catch (_) { /* 监听失败静默：还有②③兜底 */ }
    });
    this.log.i(`mtop 拦截快路径已挂载（urlPattern=/${(apiCfg.urlPattern || 'mtop')}/i）`);
  }

  /* ============ 导航 ============ */

  async goto(url) {
    this._navTs = Date.now(); // API 捕获时间游标：只认本次导航之后到达的响应
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep((this.cfg.global && this.cfg.global.pageSettleMs) || 2500); // SPA 渲染等待
    return url;
  }

  async gotoHome() {
    return await this.goto(this.cfg.site.homeUrl);
  }

  async gotoSearch(keywords, page) {
    const kw = Array.isArray(keywords) ? keywords.join(' ') : String(keywords);
    const url = this.cfg.site.searchUrlTemplate
      .replace('{keyword}', encodeURIComponent(kw))
      .replace('{page}', String(page || 1));
    return await this.goto(url);
  }

  /** 闲鱼网页版 URL 参数不翻页，必须点击分页器。返回 {ok, reason} */
  async gotoNextPage() {
    let result;
    try { result = await this.page.evaluate(NEXT_PAGE_SNIPPET); }
    catch (e) { return { ok: false, reason: 'evaluate 失败: ' + (e.message || e) }; }
    if (result !== 'clicked') return { ok: false, reason: String(result) };
    this._navTs = Date.now();
    await sleep((this.cfg.global && this.cfg.global.pageSettleMs) || 2500);
    return { ok: true };
  }

  /* ============ 数据提取（三级降级链） ============ */

  /**
   * 等待页面数据就绪（修复"加载中就被提取"竞态，2026-11-17 审查 P0）：
   * 轮询直到 ①本次导航后有 mtop 响应到达 或 ②DOM 出现商品链接，最多 maxWaitMs。
   * apiSince 传 null 表示只看 DOM（无 API 拦截场景）。提前命中立即返回。
   * @returns {'api'|'dom'|'timeout'}
   */
  async waitForData(apiSince, maxWaitMs = 10000) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (apiSince != null && this.apiCaptures.some(c => c.ts >= apiSince)) return 'api';
      try {
        const n = await this.page.evaluate(() =>
          document.querySelectorAll('a[href*="item?id="], a[href*="item.htm?id="]').length);
        if (n > 0) return 'dom';
      } catch (_) { /* 页面跳转中，下一轮再探 */ }
      await sleep(500);
    }
    return 'timeout';
  }

  _fillUrl(item) {
    if (!item.url) {
      item.url = (this.cfg.site.itemUrlTemplate || 'https://www.goofish.com/item?id={itemId}')
        .replace('{itemId}', item.itemId);
    }
    return item;
  }

  /**
   * @param {object} meta {page, taskId?, kw?}
   * @returns {Promise<{items: Array, source: string}>}
   */
  async extractItems(meta) {
    meta = meta || {};
    const ex = (this.cfg.extract || {});
    const apiCfg = ex.api || {};

    // 前置：关掉营销/登录引导弹窗（ESC + 关闭图标），否则 DOM 被遮、翻页点不到
    try {
      await this.page.keyboard.press('Escape');
      const n = await this.page.evaluate(DISMISS_OVERLAYS);
      if (n > 0) {
        this.log.i(`已关闭 ${n} 个弹窗/浮层`);
        await sleep(800);
      }
    } catch (_) {}

    // ---- 数据就绪等待：SPA 异步渲染，固定延时在网络慢时不够（p1"加载中"被提取的根因） ----
    const apiSince = apiCfg.enabled !== false ? (this._navTs || 0) : null;
    const tWait = Date.now();
    const ready = await this.waitForData(apiSince, 10000);
    if (ready === 'timeout') {
      this.log.w(`extract[${meta.kw || ''} p${meta.page}] 等待 10 秒后仍无数据（可能真为空页/加载极慢），按原流程兜底提取`);
    } else if (Date.now() - tWait > 3000) {
      this.log.i(`extract[${meta.kw || ''} p${meta.page}] 数据就绪等待 ${Date.now() - tWait}ms（${ready}）`);
    }

    // ---- ① mtop API 拦截：只扫本次导航之后到达的响应 ----
    if (apiCfg.enabled !== false) {
      const since = this._navTs || 0;
      const fresh = this.apiCaptures.filter(c => c.ts >= since);
      const found = [];
      const ids = new Set();
      for (const c of fresh) {
        for (const it of deepScanItems(c.json, { titleMinLength: ex.titleMinLength })) {
          if (ids.has(it.itemId)) continue;
          ids.add(it.itemId);
          found.push(this._fillUrl({ ...it, page: meta.page ?? null, taskId: meta.taskId ?? null }));
        }
      }
      if (found.length) {
        this.log.i(`extract[${meta.kw || ''} p${meta.page}] ①API拦截命中 ${found.length} 个（来自 ${fresh.length} 个 mtop 响应）`);
        return { items: found, source: `api(${fresh.length} resp)` };
      }
    }

    // ---- ② DOM 结构化提取 ----
    try {
      const raw = await this.page.evaluate(DOM_SEARCH_STRUCTURED, ex);
      const items = (Array.isArray(raw) ? raw : [])
        .filter(it => it && it.itemId && Number.isFinite(it.price) && it.title)
        .map(it => this._fillUrl({ ...it, page: meta.page ?? null, taskId: meta.taskId ?? null }));
      if (items.length) {
        this.log.i(`extract[${meta.kw || ''} p${meta.page}] ②DOM结构化命中 ${items.length} 个`);
        return { items, source: 'dom-structured' };
      }
    } catch (e) {
      this.log.w(`DOM 结构化提取失败（${String(e.message || e).slice(0, 80)}），降级文本解析`);
    }

    // ---- ③ "text ||| href" 文本行兜底（原 ego 管线） ----
    try {
      const snap = await this.snapshotText();
      const items = parseSnapshot(snap.text, this.cfg, meta);
      if (items.length) {
        this.log.i(`extract[${meta.kw || ''} p${meta.page}] ③文本兜底命中 ${items.length} 个`);
        return { items, source: 'text-fallback' };
      }
    } catch (e) {
      this.log.w(`文本兜底解析失败: ${String(e.message || e).slice(0, 80)}`);
    }

    // ---- 三级全空：截图落盘等人工排查 ----
    const shot = await this.dumpScreenshot(meta);
    this.log.w(`extract[${meta.kw || ''} p${meta.page}] 三级提取全部为空${shot ? `，截图: ${shot}` : ''}`);
    return { items: [], source: 'empty+screenshot' };
  }

  /** "text ||| href" 行输出（snapshot-parser 模式B 的输入契约） */
  async snapshotText() {
    return {
      text: String(await this.page.evaluate(DOM_TEXT_LINES) || ''),
      source: 'dom-text-lines',
    };
  }

  /* ============ 登录态 / 风控 ============ */

  async _bodyText() {
    try { return String(await this.page.evaluate(BODY_TEXT) || ''); }
    catch (e) { return ''; }
  }

  /** 关键词判定：不碰 Cookie、不打印敏感信息 */
  async checkLoginState() {
    // 关键：闲鱼首页会弹「登录引导」浮层（带"立即登录"文案）。只读文本会把它
    // 误判成登录墙 —— 每轮白等一轮、还会写一条假告警。先关浮层再判文本。
    try {
      const n = await this.page.evaluate(DISMISS_OVERLAYS);
      if (n > 0) this.log.i(`登录态检查：已关闭 ${n} 个登录/营销引导浮层`);
    } catch (_) { /* 关不掉继续按文本判断 */ }
    let text = await this._bodyText();
    if (!text) {
      // 网络慢/页面未加载完属常见情况（2026-11-16 18:41 误报的根源）：
      // 先等 3 秒重读，仍为空再刷新一次重读，全部失败才判"读不到"。
      await this.page.waitForTimeout(3000);
      text = await this._bodyText();
      if (!text) {
        this.log.i('页面文本为空，可能加载中：刷新首页重试一次');
        try { await this.page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (_) { /* 刷新失败继续判 */ }
        await this.page.waitForTimeout(2000);
        text = await this._bodyText();
      }
      if (!text) return { ok: false, reason: '无法读取页面文本（等待与刷新重试后仍为空）' };
    }
    const wallHints = (this.cfg.login && this.cfg.login.wallTextHints) || [];
    const hit = wallHints.find(h => text.includes(h));
    if (hit) {
      // "立即登录" 是页头/浮层的常驻文案，光看文本必然误判。
      // 页面上若已经有商品流，说明登录是好的 —— 只是引导残留，不阻断本轮。
      const hasItems = await this.page
        .evaluate(() => !!(document.querySelector('a[href*="item?id="], a[href*="item.htm?id="]')))
        .catch(() => false);
      if (!hasItems) return { ok: false, reason: `检测到登录引导（关键词「${hit}」）` };
      this.log.i(`页面含「${hit}」但已有商品流，判定为登录引导残留，不阻断`);
    }
    const sliderHints = (this.cfg.risk && this.cfg.risk.sliderHints) || [];
    const slider = sliderHints.find(h => text.includes(h));
    if (slider) return { ok: false, reason: `检测到风控验证（关键词「${slider}」）` };
    return { ok: true };
  }

  /**
   * 验证码 / 风控页检测（与登录墙判定分离）。
   *
   * 只做「识别 + 上报暂停」，绝不尝试自动过验证——自动解题是账号被重点标记最快的方式。
   * 返回 { kind: 'selector'|'text', detail } 或 null。
   */
  async detectCaptcha() {
    try {
      return await this.page.evaluate(() => {
        // ① 结构信号优先（误报率最低）：滑块容器 / 验证 iframe
        const sels = [
          '#nc_1_wrapper', '.nc-container', '.nc_scale', '#nocaptcha',
          'iframe[src*="captcha"]', 'iframe[src*="punish"]',
          '[class*="captcha"]', '[class*="slider-verify"]', '[id*="captcha"]',
        ];
        for (const s of sels) {
          const el = document.querySelector(s);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return { kind: 'selector', detail: s };
        }
        // ② 文本信号兜底：只认强提示语，避免商品描述里的"验证码"造成误判
        const t = document.body ? document.body.innerText || '' : '';
        const hints = [
          '拖动滑块', '滑动验证', '请完成验证', '完成安全验证',
          '异常访问', '操作过于频繁', '操作频繁', '环境异常', '访问受限',
        ];
        for (const h of hints) {
          if (t.includes(h)) return { kind: 'text', detail: h };
        }
        return null;
      });
    } catch (_) {
      return null; // 检测失败不阻塞主流程（还有"连续 0 商品"兜底信号）
    }
  }

  async isLoggedIn() {
    const state = await this.checkLoginState();
    if (!state.ok) return false;
    const text = await this._bodyText();
    const hints = (this.cfg.login && this.cfg.login.successTextHints) || [];
    return hints.some(h => text.includes(h));
  }

  /** 开源版无 ego 的 handOff 机制：有头模式下浏览器窗口保持，用户可直接操作 */
  async handOff() {
    this.log.i('handOff：请直接在浏览器窗口中完成登录/验证（persistent profile 会记住登录态）');
  }

  /* ============ 卖家审查 ============ */

  /** 当前商品详情页 → {nickname, sellerUrl, raw}（规则集中在 cfg.sellerCheck.sellerLinkRegex） */
  async getSellerInfo(cfg) {
    const pattern = (cfg.sellerCheck && cfg.sellerCheck.sellerLinkRegex) || 'personal|shop|user';
    try {
      const info = await this.page.evaluate(SELLER_INFO_SNIPPET, pattern);
      return { nickname: (info && info.text) || '', sellerUrl: (info && info.href) || '', raw: [] };
    } catch (_) {
      return { nickname: '', sellerUrl: '', raw: [] };
    }
  }

  /* ============ 排查辅助 / 收尾 ============ */

  /** 截图落盘：logs/shots/<kw>-p<page>-<ts>.png */
  async dumpScreenshot(meta) {
    try {
      const dir = path.join(ROOT, 'logs', 'shots');
      fs.mkdirSync(dir, { recursive: true });
      const name = `${(meta && meta.kw) || 'page'}-p${(meta && meta.page) || 0}-${Date.now()}.png`.replace(/[^\w.-]/g, '_');
      const file = path.join(dir, name);
      await this.page.screenshot({ path: file, fullPage: false });
      return file;
    } catch (_) {
      return null;
    }
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    try { await this.ctx.close(); } catch (_) {} // 关闭 BrowserContext：释放进程/句柄/内存，防长跑泄漏
    this.ctx = null;
    this.page = null;
    this.apiCaptures = []; // 释放拦截缓冲引用
  }
}
