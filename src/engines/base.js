'use strict';
/**
 * engines/base.js —— 引擎抽象接口 + 工厂
 *
 * monitor.js 只依赖本契约，不感知具体引擎。所有引擎必须实现：
 *
 *   openSpace()                启动/复用浏览器会话（含登录态 profile）
 *   goto(url)                  导航并等待渲染稳定 → url
 *   gotoHome()                 打开站点首页
 *   gotoSearch(keywords, page) 打开关键词搜索页
 *   gotoNextPage()             点击分页器翻页 → {ok, reason?}
 *   extractItems(meta)         三级降级提取 → {items:[{itemId,title,price,url,page}], source}
 *   snapshotText()             "text ||| href" 文本行 → {text, source}（兜底契约）
 *   checkLoginState()          登录/风控检测 → {ok, reason?}
 *   isLoggedIn()               登录成功判定 → boolean
 *   getSellerInfo(cfg)         当前详情页卖家信息 → {nickname, sellerUrl, raw}
 *   handOff()                  人工介入提示（引擎自定义行为）
 *   dumpScreenshot(meta)       排查截图落盘 → path|null
 *   close()                    关闭会话
 *
 * 引擎选择：config.engine.name = "playwright"（默认，开源版）| "ego"（仅 WorkBuddy 运行时）
 */

export class EngineBase {
  _notImplemented(name) { throw new Error(`当前引擎未实现 ${name}()`); }
  async openSpace() { this._notImplemented('openSpace'); }
  async goto(_url) { this._notImplemented('goto'); }
  async gotoHome() { this._notImplemented('gotoHome'); }
  async gotoSearch(_keywords, _page) { this._notImplemented('gotoSearch'); }
  async gotoNextPage() { this._notImplemented('gotoNextPage'); }
  async extractItems(_meta) { this._notImplemented('extractItems'); }
  async snapshotText() { this._notImplemented('snapshotText'); }
  async checkLoginState() { this._notImplemented('checkLoginState'); }
  async isLoggedIn() { this._notImplemented('isLoggedIn'); }
  async getSellerInfo(_cfg) { this._notImplemented('getSellerInfo'); }
  async handOff() { this._notImplemented('handOff'); }
  async dumpScreenshot(_meta) { this._notImplemented('dumpScreenshot'); }
  async close() { this._notImplemented('close'); }
}

/** 引擎工厂：按 config.engine.name 构造适配器实例 */
export async function createEngine(cfg, log) {
  const name = (cfg.engine && cfg.engine.name) || 'playwright';

  if (name === 'ego') {
    // ego 引擎依赖 WorkBuddy 运行时全局 helper（taskSpace 等），开源版不发布此文件
    const { EgoAdapter } = await import('./ego.js');
    return new EgoAdapter(cfg, log);
  }

  const { PlaywrightAdapter } = await import('./playwright.js');
  return new PlaywrightAdapter(cfg, log);
}
