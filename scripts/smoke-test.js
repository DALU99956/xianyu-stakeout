'use strict';
/**
 * scripts/smoke-test.js —— 引擎冒烟测试（不进业务漏斗，纯诊断）
 *
 * 做什么：启动浏览器 → 首页登录态检测 → 搜第一个任务的关键词 →
 *         跑三级降级提取 → 打印提取来源/命中数/样例 → 截图 → 关闭。
 * 用途：新装环境验证 Patchright 是否能正常出数据；排查"抓不到东西"时先跑这个。
 * 运行：node scripts/smoke-test.js
 * 退出码：0 = 提取到商品；3 = 引擎能跑但 0 命中（看截图排查）；1 = 引擎故障
 */

import fs from 'node:fs';
import path from 'node:path';
import { createEngine } from '../src/engines/base.js';
import { makeLogger } from '../src/core/logger.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
cfg.engine = { ...(cfg.engine || {}), headless: false }; // 冒烟强制有头，方便观察
const log = makeLogger(ROOT);

async function main() {
  const adapter = await createEngine(cfg, log);
  try {
    await adapter.openSpace();

    // 1. 首页 + 登录态
    await adapter.gotoHome();
    const st = await adapter.checkLoginState();
    log.i(`登录态检测: ${st.ok ? '正常' : '未登录/风控 —— ' + st.reason}`);
    const loggedIn = st.ok && await adapter.isLoggedIn();
    log.i(`已登录判定: ${loggedIn ? '是' : '否（未登录不影响搜索提取，只影响聊单）'}`);

    // 2. 第一个启用任务的关键词
    const task = cfg.tasks.find(t => t.enabled && t.type === 'keyword');
    if (!task) throw new Error('config.tasks 里没有启用中的 keyword 任务');
    const kw = task.keywords[0];
    log.i(`冒烟关键词: 「${kw}」（任务 ${task.id}）`);

    // 3. 搜索 + 三级降级提取
    await adapter.gotoSearch([kw], 1);
    await new Promise(r => setTimeout(r, 2000)); // 给 mtop 响应留抵达时间
    const { items, source } = await adapter.extractItems({ page: 1, kw });
    log.i(`提取结果: source=${source} count=${items.length} apiCaptures=${adapter.apiCaptures.length}`);

    // 4. 样例输出
    for (const it of items.slice(0, 5)) {
      log.i(`  样例 ¥${it.price} | ${it.title.slice(0, 36)} | ${String(it.url).slice(0, 64)}`);
    }
    const shot = await adapter.dumpScreenshot({ kw, page: 1 });
    if (shot) log.i(`页面截图: ${shot}`);

    // 5. mtop 捕获诊断：每个响应的 URL + 深度扫描结果；search 类响应原文落盘
    const dumpDir = path.join(ROOT, 'logs', 'mtop-dump');
    fs.mkdirSync(dumpDir, { recursive: true });
    for (const c of adapter.apiCaptures.slice(0, 12)) {
      const u = c.url.replace(/\?.*$/, '').slice(-70);
      let found = 0;
      try {
        const { deepScanItems } = await import('../src/extract/api-extract.js');
        found = deepScanItems(c.json, {}).length;
      } catch (_) {}
      log.i(`  mtop: ...${u} → 扫出 ${found} 个候选商品`);
      if (/search/i.test(c.url)) {
        const file = path.join(dumpDir, `search-${Date.now()}-${found}.json`);
        fs.writeFileSync(file, JSON.stringify({ url: c.url, body: c.json }, null, 2), 'utf8');
        log.i(`    → search 响应已落盘: ${file}`);
      }
    }

    if (items.length === 0) {
      log.w('0 命中：若 apiCaptures>0 是字段结构问题（调 extract 配置）；若 =0 可能登录墙/改版/风控，看上方截图');
      process.exitCode = 3;
    } else {
      log.i('冒烟测试 PASS ✔');
    }
  } finally {
    await adapter.close().catch(() => {});
  }
}

main().catch(e => {
  log.e('冒烟测试失败', e);
  process.exitCode = 1;
});
