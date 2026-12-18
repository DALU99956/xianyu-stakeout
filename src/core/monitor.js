'use strict';
/**
 * core/monitor.js —— 闲鱼盯梢主流程（引擎无关，引擎由 config.engine.name 决定）
 *
 * 流程：创建引擎 → 登录态检查（有头模式可现场等待人工登录）→
 *       按「唯一关键词」分组扫描（同关键词只扫一遍，商品分流给多任务）→
 *       提取（引擎内部三级降级：mtop API 拦截 → DOM 结构化 → 文本兜底）→
 *       全局过滤 → 任务级过滤（规格硬匹配 + 价格区间）→ 去重 →
 *       卖家审查漏斗 → 桌面通知 → 写日志/存档
 *
 * 退出码约定：0 正常结束 / 1 运行错误 / 2 登录态或风控需要人工介入
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEngine } from '../engines/base.js';
import { makeLogger } from './logger.js';
import { sleep, randomBetween } from './util.js';
import { matchesSpec, relevanceRatio } from './filters.js';
import * as dedupe from './dedupe.js';
import { parseSnapshot } from '../extract/snapshot-parser.js';
import { generateReport } from '../report.js';
import * as riskState from './risk-state.js';
import { loadConfig } from './load-config.js';
import * as desktop from '../notify/index.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const log = makeLogger(ROOT);
const cfg = loadConfig(ROOT, log);

function summarizeItem(it) {
  return `¥${it.price} ${it.title}`.slice(0, 80);
}

/** 告警持久化：每轮结束时整体覆盖（干净轮次自动清除旧告警），report.js 从这里读 */
function writeAlerts(alerts) {
  const file = path.join(ROOT, 'data', 'alerts.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ updatedAt: new Date().toISOString(), alerts }, null, 2),
    'utf8'
  );
}

const isRiskReason = r => /滑块|验证码|安全验证|风控/.test(r || '');

/** 看板拉黑名单（data/blacklist.json）：itemIds=商品ID，sellers=卖家昵称。控制台一键拉黑写入 */
function loadBlacklist() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'blacklist.json'), 'utf8'));
    return { itemIds: (j.itemIds || []).map(String), sellers: j.sellers || [] };
  } catch (_) { return { itemIds: [], sellers: [] }; }
}

/**
 * 第五级漏斗：商品描述级过滤（优惠券引流 / 回收商）
 * 数据源：mtop API 拦截时从 exContent.title 一并带出的 description + sellerNick，
 * 零额外访问、零风控暴露。命中任一特征词即拦截。
 * @returns {string|null} 命中的特征词（null=通过）
 */
function descriptionHit(item, cfg) {
  const words = (cfg.global && cfg.global.fakeGoodsBlacklist) || [];
  if (!words.length) return null;
  const text = `${item.description || ''} ${item.title || ''}`;
  return words.find(w => w && text.includes(w)) || null;
}

/**
 * 卖家背景审查：进详情页 → 拿昵称/主页链接 → 黑名单判定 → 进主页数在售同类。
 * 返回 { type: 'personal'|'merchant'|'unknown', nickname, sellerUrl, totalItems, sameItems, reason }
 */
async function reviewSeller(adapter, item, task, cfg) {
  const sc = cfg.sellerCheck || {};
  const res = { type: 'unknown', nickname: '', sellerUrl: '', totalItems: null, sameItems: null, reason: '' };
  try {
    await adapter.goto(cfg.site.itemUrlTemplate.replace('{itemId}', item.itemId));
    const info = await adapter.getSellerInfo(cfg);
    res.nickname = info.nickname;
    res.sellerUrl = info.sellerUrl;
    if (info.nickname && (sc.nicknameBlacklist || []).some(w => info.nickname.includes(w))) {
      res.type = 'merchant';
      res.reason = `昵称「${info.nickname}」命中黑名单`;
      return res;
    }
    if (!info.sellerUrl) {
      res.reason = '详情页未找到卖家主页链接';
      res.type = sc.onCheckFail === 'skip' ? 'merchant' : 'unknown';
      return res;
    }
    await adapter.goto(info.sellerUrl);
    if (adapter.waitForData) await adapter.waitForData(null, 8000); // 等 DOM 商品链接出现（最多 8 秒）
    let snap = await adapter.snapshotText();
    let onSale = parseSnapshot(snap.text, cfg, {}) || [];
    if (onSale.length === 0) {
      // 主页可能未加载完：等待后重试一次，避免把"没取到数据"误判成"个人卖家"
      await sleep(3000);
      snap = await adapter.snapshotText();
      onSale = parseSnapshot(snap.text, cfg, {}) || [];
      if (onSale.length > 0) res.reason = '主页首次快照为空，重试后取到数据；';
    }
    res.totalItems = onSale.length;
    if (res.totalItems === 0) {
      res.type = 'unknown';
      res.reason += '卖家主页未取到任何在售商品，判定不可靠';
      return res;
    }
    const words = (task.keywords || []).map(k => k.toLowerCase());
    res.sameItems = onSale.filter(it => words.some(w => (it.title || '').toLowerCase().includes(w))).length;
    res.type = res.sameItems > (sc.maxSameItemCount ?? 3) ? 'merchant' : 'personal';
    res.reason += `主页在售 ${res.totalItems} 件，同类 ${res.sameItems} 件`;
  } catch (e) {
    res.reason = '审查异常: ' + String(e.message || e).slice(0, 100);
    res.type = (sc.onCheckFail === 'skip') ? 'merchant' : 'unknown';
  }
  return res;
}

/**
 * 登录墙现场等待：有头模式下浏览器窗口是真实可见的，
 * 用户直接在里面完成扫码/滑块，轮询登录态，恢复后重新校验首页。
 */
async function waitForLogin(adapter) {
  const lc = cfg.login || {};
  const waitMinutes = lc.waitMinutes ?? 5;
  const pollMs = lc.pollIntervalMs || 5000;
  log.w(`请在浏览器窗口中完成登录/安全验证（最长等待 ${waitMinutes} 分钟）...`);
  await adapter.handOff();
  const deadline = Date.now() + waitMinutes * 60000;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const s = await adapter.checkLoginState();
    if (s.ok) {
      await adapter.gotoHome();
      const s2 = await adapter.checkLoginState();
      if (s2.ok) { log.i('登录态已恢复，继续本轮扫描'); return true; }
    }
  }
  return false;
}

async function runRound(adapter, taskIds) {
  // 0. 启动浏览器会话（通道降级：chrome → msedge → 内置 Chromium）
  await adapter.openSpace();

  const roundAlerts = []; // 本轮告警（风控/登录墙），收轮时写入 data/alerts.json 供看板展示

  const stats = { pages: 0, fetched: 0, hits: 0, hitsPersonal: 0, errors: 0, filteredPrice: 0, filteredKeyword: 0, filteredSpec: 0, filteredSpecInc: 0, filteredSpecExc: 0, filteredFake: 0, filteredBlacklist: 0, sources: {} };
  let resultsProveLoggedIn = false; // 本轮抓到相关商品 → 开轮时的"登录墙"判定属误报，收轮时撤销

  // 1. 登录态/风控检查（打开首页 → 关键词判定）
  await adapter.gotoHome();
  const state = await adapter.checkLoginState();
  if (!state.ok) {
    const kind = isRiskReason(state.reason) ? 'risk' : 'login';

    // 风控（滑块/验证码/异常访问）：立即熔断 2 小时，不再"等 5 分钟人工"
    // —— 停留在一个被标记的页面上反复重试，是账号被加重处罚最快的方式。
    if (kind === 'risk') {
      const cooldown = (cfg.risk && cfg.risk.captchaCooldownMinutes) || 120;
      const reason = `${state.reason}｜账号可能被重点标记，已暂停扫描 ${cooldown} 分钟；请人工到浏览器窗口处理，勿用脚本自动过验证`;
      riskState.openCircuit(ROOT, cooldown, reason);
      log.e(`🛑 风控熔断：${reason}`);
      roundAlerts.push({ type: 'risk', reason, at: new Date().toISOString() });
      writeAlerts(roundAlerts);
      await desktop.toast('闲鱼盯梢：🛑 风控熔断', [`已暂停扫描 ${cooldown} 分钟`, '请人工到浏览器窗口完成验证'], cfg.notify);
      stats.circuit = true;
      return stats;
    }

    // 读不到页面文本 ≠ 登录失效：多为首页加载慢。刷新重试一次再下结论（2026-11-16 修订）
    if (String(state.reason || '').includes('无法读取页面文本')) {
      log.w('页面文本读取失败，疑似加载慢：5 秒后刷新首页重试一次');
      await sleep(5000);
      try { await adapter.gotoHome(); } catch (_) { /* 重试失败走原有告警流程 */ }
      const retry = await adapter.checkLoginState();
      if (retry.ok) {
        log.i('重试后页面正常，判定为网络抖动，不告警');
        state.ok = true;
      }
    }

    if (!state.ok) {
      log.e(`⚠️⚠️⚠️  需要人工介入（【登录失效】请前往浏览器重新扫码）`);
      log.e(`⚠️ 原因: ${state.reason}`);
      await desktop.toast('闲鱼盯梢：需要人工介入', [state.reason, '请在浏览器窗口完成扫码登录'], cfg.notify);
      roundAlerts.push({ type: kind, reason: state.reason, at: new Date().toISOString() });
      const headless = !!(cfg.engine && cfg.engine.headless);
      const recovered = headless ? false : await waitForLogin(adapter);
      if (!recovered) {
        writeAlerts(roundAlerts);
        try { await generateReport(ROOT, cfg, null, []); } catch (_) {}
        log.w('登录态未恢复，本轮结束（exitReason=login）');
        // 不再直接烙 process.exitCode——watch 模式下那会污染整个调度器进程的退出码
        stats.exitReason = 'login';
        return stats;
      }
    }
  }

  const seen = dedupe.loadSeen(ROOT, log);
  const blacklist = loadBlacklist();
  const blItemIds = new Set(blacklist.itemIds);
  const keywordTasks = cfg.tasks.filter(t => t.enabled && t.type === 'keyword')
    .filter(t => !taskIds || taskIds.includes(t.id));

  // ===== 第一阶段：按「唯一关键词」分组扫描（同关键词只扫一遍，防重复访问） =====
  const kwGroups = new Map(); // kw -> [tasks]
  for (const task of keywordTasks) {
    for (const kw of task.keywords) {
      if (!kwGroups.has(kw)) kwGroups.set(kw, []);
      kwGroups.get(kw).push(task);
    }
  }
  const perTaskHits = new Map(keywordTasks.map(t => [t, []]));
  const perTaskSeen = new Map(keywordTasks.map(t => [t, new Set()]));
  const verdictCache = new Map(); // 本轮卖家审查缓存：同一商品多任务共享判定结果

  const minPriceGlobal = cfg.global.minPrice ?? 0;
  const excludeWords = cfg.global.excludeKeywords || [];

  let kwIndex = 0;
  let circuitTripped = false;

  for (const [kw, tasks] of kwGroups) {
    if (circuitTripped) break;

    // 关键词之间至少 5 秒随机间隔（同关键词的多任务已合并成一次扫描，此处只管词间节奏）
    if (kwIndex > 0) {
      const gap = randomBetween(cfg.global.keywordDelayMs || [5000, 9000]);
      log.i(`关键词切换：等待 ${(gap / 1000).toFixed(1)} 秒（拟人节奏）`);
      await sleep(gap);
    }
    kwIndex += 1;

    const maxPages = Math.min(Math.max(...tasks.map(t => t.pages || 0), cfg.global.maxPages || 2), 3); // 风控：最多 3 页
    const scanned = [];
    const scannedIds = new Set();

    for (let page = 1; page <= maxPages; page++) {
      await sleep(randomBetween(cfg.global.randomDelayMs || [2000, 4000])); // 页间 2-4 秒拟人延迟
      try {
        if (page === 1) {
          await adapter.gotoSearch([kw], 1);
        } else {
          const nav = await adapter.gotoNextPage();
          if (!nav.ok) { log.i(`kw=${kw} 第 ${page} 页不可达（${nav.reason}），本关键词结束`); break; }
        }

        // 风控熔断检查：导航后先确认没被拦在验证页上，再谈提取
        const cap = await adapter.detectCaptcha();
        if (cap) {
          const cooldown = (cfg.risk && cfg.risk.captchaCooldownMinutes) || 120;
          const reason = `「${kw}」第 ${page} 页检测到验证码/安全验证（${cap.detail}）｜账号可能被重点标记，已暂停扫描 ${cooldown} 分钟；请人工到浏览器窗口处理，勿用脚本自动过验证`;
          riskState.openCircuit(ROOT, cooldown, reason);
          log.e(`🛑 风控熔断：${reason}`);
          roundAlerts.push({ type: 'risk', reason, at: new Date().toISOString() });
          writeAlerts(roundAlerts); // 立即落盘：哪怕进程随后被杀，熔断状态也留得住
          await desktop.toast('闲鱼盯梢：🛑 风控熔断', [`已暂停扫描 ${cooldown} 分钟`, '请人工到浏览器窗口完成验证'], cfg.notify);
          circuitTripped = true;
          stats.circuit = true;
          break;
        }

        // 三级降级提取（mtop API 拦截 → DOM 结构化 → 文本兜底），引擎内部实现
        const { items, source } = await adapter.extractItems({ page, kw });
        stats.sources[source] = (stats.sources[source] || 0) + 1;
        log.i(`kw=${kw} page=${page} 提取来源=${source} 商品=${items.length}`);

        const before = items.length;
        let deduped = items.filter(it => !scannedIds.has(it.itemId));
        deduped.forEach(it => scannedIds.add(it.itemId));
        // 看板拉黑：用户在控制台手动拉黑的商品直接丢弃（先存原始数，防止下方翻页失效误判）
        const rawCount = deduped.length;
        if (blItemIds.size) {
          const blBefore = deduped.length;
          deduped = deduped.filter(it => !blItemIds.has(String(it.itemId)));
          if (deduped.length < blBefore) {
            stats.filteredBlacklist += blBefore - deduped.length;
            log.i(`kw=${kw} page=${page} 🚫 看板拉黑拦截 ${blBefore - deduped.length} 个（你手动拉黑的商品）`);
          }
        }
        stats.pages += 1;
        stats.fetched += deduped.length;

        // 翻页失效信号：点击下一页后内容完全没变（按拉黑前的原始数判断）
        if (page > 1 && before > 0 && rawCount > 0 && deduped.length === 0) {
          log.w(`kw=${kw} 第 ${page} 页与之前内容重复，分页可能失效，停止本关键词`);
          break;
        }
        log.i(`kw=${kw} page=${page} 新商品 ${deduped.length} 个`);

        // 风控信号：连续多页 0 商品 → 可能滑块/改版/登录失效（原始数为 0 才算，排除整页被拉黑的情况）
        if (rawCount === 0 && deduped.length === 0 && page >= (cfg.risk.zeroItemsThreshold || 2)) {
          const reason = `「${kw}」连续 ${page} 页 0 商品，疑似风控或页面改版，请人工检查`;
          log.e(`⚠️⚠️⚠️  风控告警: ${reason}`);
          roundAlerts.push({ type: 'risk', reason, at: new Date().toISOString() });
          await desktop.toast('闲鱼盯梢：⚠️ 抓取异常', [`「${kw}」连续 ${page} 页 0 商品，请人工检查`], cfg.notify);
          break;
        }

        // 全局过滤（一次统计）：价格下限（滤 ¥1 起拍占位） + 排除词（滤租赁等） + 描述特征词（滤优惠券/回收）
        const p1 = deduped.filter(it => it.price < minPriceGlobal).length;
        const p2 = deduped.filter(it => it.price >= minPriceGlobal && (excludeWords.some(w => (it.title || '').includes(w)))).length;
        stats.filteredPrice += p1;
        stats.filteredKeyword += p2;

        // 第五级：描述级过滤（在价格/排除词之后，规格匹配之前）
        const beforeFake = deduped.length - p1 - p2;
        const fakeHits = [];
        const cleanItems = deduped.filter(it => {
          if (it.price < minPriceGlobal || excludeWords.some(w => (it.title || '').includes(w))) return true; // 已被前面过滤，不重复统计
          const hit = descriptionHit(it, cfg);
          if (hit) {
            stats.filteredFake += 1;
            fakeHits.push({ id: it.itemId, word: hit, seller: it.sellerNick || '' });
            return false;
          }
          return true;
        });
        if (fakeHits.length) {
          log.i(`kw=${kw} page=${page} 🚫 描述级拦截 ${fakeHits.length} 个（优惠券/回收引流）: ` +
            fakeHits.slice(0, 3).map(h => `${h.id}[${h.word}]卖家=${h.seller || '?'}`).join(' / '));
        }
        if (p1 + p2 > 0) {
          log.i(`kw=${kw} page=${page} 过滤：低于¥${minPriceGlobal} ${p1} 个，命中排除词 ${p2} 个`);
        }
        scanned.push(...cleanItems);
      } catch (e) {
        stats.errors += 1;
        log.e(`kw=${kw} page=${page} 抓取失败`, e);
      }
    }

    // ===== 登录失效检测：搜索结果被降级成"推荐流"时 fetched 正常但永不命中 =====
    if (scanned.length >= 8) {
      const ratio = relevanceRatio(scanned, kw);
      if (ratio < 0.15) {
        const reason = `「${kw}」抓到的 ${scanned.length} 个商品中仅 ${Math.round(ratio * 100)}% 与关键词相关，疑似登录失效（搜索被降级为推荐流），请打开浏览器窗口检查登录态`;
        log.e(`⚠️⚠️⚠️  ${reason}`);
        roundAlerts.push({ type: 'login', reason, at: new Date().toISOString() });
        await desktop.toast('闲鱼盯梢：疑似登录失效', [`「${kw}」结果与关键词无关，请检查登录`], cfg.notify);
      } else {
        log.i(`kw=${kw} 结果相关度 ${Math.round(ratio * 100)}%（${scanned.length} 个商品）`);
        if (ratio >= 0.3) resultsProveLoggedIn = true; // 事实胜于文本：抓到相关商品说明登录是好的
      }
    }

    // ===== 第二阶段：扫到的商品分流给共享该关键词的各任务，做任务级过滤 =====
    for (const task of tasks) {
      const taskSeen = perTaskSeen.get(task);
      const allHits = perTaskHits.get(task);
      const items = scanned.filter(it => !taskSeen.has(it.itemId));
      items.forEach(it => taskSeen.add(it.itemId));
      if (items.length === 0) continue;

      const tMin = task.minPrice ?? minPriceGlobal;
      const tMax = task.maxPrice;
      const specChecked = items.map(it => ({ it, spec: matchesSpec(it.title, task) }));
      const specFail = specChecked.filter(x => !x.spec.ok);
      const incMiss = specFail.filter(x => x.spec.reason.startsWith('缺必含')).length;
      stats.filteredSpec += specFail.length;
      stats.filteredSpecInc += incMiss;
      stats.filteredSpecExc += specFail.length - incMiss;
      if (specFail.length > 0) {
        const sample = specFail.slice(0, 2).map(x => `${x.spec.reason} | ${x.it.title.slice(0, 28)}`);
        log.i(`task=${task.id} 规格拦截 ${specFail.length} 个（缺必含词 ${incMiss}，命中排除词 ${specFail.length - incMiss}）样例: ${sample.join(' / ')}`);
      }

      const hits = specChecked
        .filter(x => x.spec.ok)
        .map(x => x.it)
        .filter(it => (tMax == null || it.price <= tMax) && it.price >= tMin && !excludeWords.some(w => (it.title || '').includes(w)));
      const tag = task.label || task.id;
      log.i(`task=${task.id}(${tag}) 价格¥${tMin}~${tMax == null ? '不限' : tMax} 命中 ${hits.length} 个`);
      allHits.push(...hits);
    }
  }

  // ===== 第三阶段：逐任务去重 → 卖家审查漏斗 → 桌面通知 =====
  const roundItems = []; // 本轮通过规格的商品（含被卖家审查拦下的），喂给看板与命中归档
  for (const task of keywordTasks) {
    if (stats.circuit) break; // 已熔断：不再继续卖家审查，避免继续制造访问
    const allHits = perTaskHits.get(task);
    const tag = task.label || task.id;

    // 2. 去重
    const fresh = dedupe.filterNew(allHits, seen);
    log.i(`task=${task.id}(${tag}) 命中 ${allHits.length} 个，其中新品 ${fresh.length} 个`);

    // 3. 卖家审查漏斗 + 桌面通知
    if (fresh.length > 0) {
      const sc = cfg.sellerCheck || { enabled: false };
      let popItems = [];

      if (sc.enabled && task.notifyDesktop) {
        // 漏斗：只深挖最便宜的 Top-N，其余记为未审查，防风控翻车
        const candidates = [...fresh].sort((a, b) => a.price - b.price).slice(0, sc.maxSellerCheckPerRound || 5);
        for (const cand of candidates) {
          await sleep(randomBetween(sc.checkDelayMs || [2000, 5000])); // 主页间拟人延迟
          // 同一轮里多个任务共享审查结果，不重复访问卖家主页
          let verdict = verdictCache.get(cand.itemId);
          if (!verdict) {
            const nick = cand.sellerNick || '';
            if (nick && blacklist.sellers.includes(nick)) {
              // 卖家被拉黑：不访问主页，直接判定商家（零额外访问）
              verdict = { type: 'merchant', nickname: nick, reason: `卖家「${nick}」在看板拉黑名单` };
            } else {
              verdict = await reviewSeller(adapter, cand, task, cfg);
            }
            verdictCache.set(cand.itemId, verdict);
          }
          cand.seller = verdict;
          if (verdict.type === 'merchant') {
            log.i(`SKIP ${cand.itemId} ¥${cand.price} 判定=商家（${verdict.reason}）`);
          } else {
            log.i(`PASS ${cand.itemId} ¥${cand.price} 判定=${verdict.type === 'personal' ? '个人' : '未确认'}（${verdict.reason}）`);
            popItems.push(cand);
            if (verdict.type === 'personal') stats.hitsPersonal += 1; // 口径修正：未确认不再计入"个人"
          }
        }
        // 最便宜的个人卖家：页面停在 ta 的商品详情页，方便用户立刻接管聊单
        const lastPersonal = [...popItems].sort((a, b) => a.price - b.price)[0];
        if (lastPersonal) {
          try { await adapter.goto(cfg.site.itemUrlTemplate.replace('{itemId}', lastPersonal.itemId)); } catch (_) {}
        }
      } else {
        popItems = fresh; // 未开启卖家审查：全部通知
      }

      if (popItems.length > 0 && task.notifyDesktop) {
        const sorted = [...popItems].sort((a, b) => a.price - b.price);
        const body = sorted.slice(0, 4).map(it => {
          const s = it.seller || {};
          const sellerTag = s.type === 'personal'
            ? `卖家：个人 | 在售宝贝：${s.totalItems ?? '?'} 件`
            : (s.type === 'merchant' ? '卖家：商家' : '卖家：未确认');
          return `¥${it.price} | ${sellerTag} | ${summarizeItem(it)}`;
        });
        if (sorted.length > 4) body.push(`…等共 ${sorted.length} 个`);
        const launchUrl = cfg.site.itemUrlTemplate.replace('{itemId}', sorted[0].itemId);
        const r = await desktop.toast(
          sc.enabled ? `发现个人闲置！【${tag}】${sorted.length} 个` : `闲鱼盯梢：【${tag}】有 ${sorted.length} 个新品`,
          body, cfg.notify, launchUrl
        );
        if (!r.ok) {
          log.e(`桌面通知发送失败(${r.via}): ${r.error}`);
          // 通知是最终出口，失败必须让用户在看板看见（2026-11-23 审查 P1-12）
          roundAlerts.push({
            type: 'notify',
            reason: `桌面通知发送失败（${r.via}）：${String(r.error || '').slice(0, 100)}——盯梢在运行，但你可能收不到弹窗，请检查系统通知设置`,
            at: new Date().toISOString(),
          });
        } else {
          log.i(`桌面通知已发送 via ${r.via}（任务=${task.id}${sc.enabled ? '，点击弹窗可直达最便宜商品' : ''}）`);
        }
      }

      // 全部新品标记已处理（卖家类型入档：贩子下轮不再重复审查）
      const scEnabled = !!(cfg.sellerCheck && cfg.sellerCheck.enabled);
      dedupe.markNotified(fresh, seen, it => ({
        sellerType: it.seller ? it.seller.type : (scEnabled ? 'unreviewed' : 'notified'),
        nickname: (it.seller && it.seller.nickname) || null,
        sameItems: (it.seller && it.seller.sameItems) ?? null,
        taskId: it.taskId || task.id,
      }));
      stats.hits += popItems.length;
      for (const f of fresh) {
        const vTag = f.seller ? (f.seller.type === 'merchant' ? '商家已拦' : f.seller.type) : (scEnabled ? '未深挖' : '已弹窗');
        log.i(`记录 ${f.itemId} ¥${f.price} [${tag}|${vTag}] ${f.title.slice(0, 40)}`);
        roundItems.push({
          taskId: task.id, tag,
          itemId: f.itemId, title: f.title, price: f.price, url: f.url || cfg.site.itemUrlTemplate.replace('{itemId}', f.itemId),
          sellerType: f.seller ? f.seller.type : (scEnabled ? 'unreviewed' : 'notified'),
          nickname: (f.seller && f.seller.nickname) || f.sellerNick || null,
          sameItems: (f.seller && f.seller.sameItems) ?? null,
          area: f.area || null,
          tags: Array.isArray(f.tags) ? f.tags.slice(0, 5) : [],
          postedMinutes: f.postedMinutes ?? null,
          wantCount: f.wantCount ?? null,
        });
      }
    }
  }

  dedupe.saveSeen(ROOT, seen);
  const srcSummary = Object.entries(stats.sources).map(([s, n]) => `${s}×${n}`).join(' ');
  log.i(`=========== 收轮 pages=${stats.pages} fetched=${stats.fetched} hit=${stats.hits} 个人=${stats.hitsPersonal} 滤低价=${stats.filteredPrice} 滤排除词=${stats.filteredKeyword} 🚫滤优惠券/回收=${stats.filteredFake} 看板拉黑=${stats.filteredBlacklist} 规格拦截=${stats.filteredSpec}（缺必含=${stats.filteredSpecInc} 命中排除=${stats.filteredSpecExc}）err=${stats.errors} 来源[${srcSummary}] ===========`);

  // 告警落盘（干净轮次覆盖为空数组 → 自动清除旧告警）+ 看板更新（失败不影响主流程）
  if (resultsProveLoggedIn) {
    const before = roundAlerts.length;
    for (let i = roundAlerts.length - 1; i >= 0; i--) {
      if (roundAlerts[i].type === 'login') roundAlerts.splice(i, 1);
    }
    if (before !== roundAlerts.length) {
      log.i(`本轮实际抓到相关商品，开轮时的「登录引导」判定为误报，已撤销 ${before - roundAlerts.length} 条登录告警`);
    }
  }
  writeAlerts(roundAlerts);
  if (roundAlerts.length) {
    log.e(`⚠️ 本轮存在 ${roundAlerts.length} 条未处理告警，已标记到看板（npm run report 查看）`);
  }
  try {
    const file = await generateReport(ROOT, cfg, stats, roundItems);
    log.i(`看板已更新: ${file}`);
  } catch (e) {
    log.w(`看板生成失败: ${String(e.message || e).slice(0, 100)}`);
  }
  return stats;
}

/** 会话保活缓存（engine.sessionKeepAlive=true 时跨轮复用浏览器，避免每轮开关窗口） */
let _keepAliveAdapter = null;
let _keepAliveFlag = false; // 仅 watch 模式开启；单轮模式（npm start）跑完必须关浏览器退出

/** watch 模式开关（scheduler 启动时调用） */
function setKeepAlive(on) { _keepAliveFlag = !!on; }

/** 关闭保活会话（调度器退出时调用，防止孤儿浏览器进程） */
async function shutdown() {
  _keepAliveFlag = false;
  if (_keepAliveAdapter) {
    await _keepAliveAdapter.close().catch(() => {});
    _keepAliveAdapter = null;
  }
}

/** 单轮入口：创建引擎 → 跑一轮 → 按配置关闭/保活。返回本轮 stats（scheduler / cli 复用）
 *  @param {string[]} [taskIds] 仅扫描指定任务（不传=全部启用任务）；调度器按任务独立间隔分流时使用 */
async function runOnce(taskIds) {
  const engineName = (cfg.engine && cfg.engine.name) || 'playwright';
  const scope = taskIds ? `，任务范围=[${taskIds.join(',')}]` : '';
  log.i(`================ 闲鱼盯梢 开轮（engine=${engineName}${scope}）================`);
  const keepAlive = _keepAliveFlag && !!(cfg.engine && cfg.engine.sessionKeepAlive);
  let adapter;
  if (keepAlive && _keepAliveAdapter && !_keepAliveAdapter._closed && _keepAliveAdapter.ctx) {
    adapter = _keepAliveAdapter;
  } else {
    adapter = await createEngine(cfg, log);
    if (keepAlive) _keepAliveAdapter = adapter;
  }
  try {
    return await runRound(adapter, taskIds);
  } finally {
    if (!keepAlive) {
      await adapter.close().catch(() => {});
      log.i('浏览器会话已关闭');
    }
  }
}

// 直接执行本文件（npm start / node src/core/monitor.js）时跑一轮；
// 被 import（scheduler.js / bin/cli.js）时不自动执行
const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  runOnce().then(stats => {
    // 单轮模式才用退出码表达"需要人工登录"；watch 模式由 scheduler 接管，不设退出码
    if (stats && stats.exitReason === 'login') process.exitCode = 2;
  }).catch(e => {
    log.e('本轮运行 fatal', e);
    if (cfg.global.toastOnError) {
      desktop.toast('闲鱼盯梢：运行错误', [String((e && e.message) || e).slice(0, 160)], cfg.notify).catch(() => {});
    }
    process.exitCode = 1;
  });
}

export { runOnce, shutdown, setKeepAlive };
