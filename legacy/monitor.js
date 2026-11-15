'use strict';
/**
 * monitor.js —— 闲鱼盯梢主入口（由 ego-browser nodejs 运行，ESM）
 *
 * 流程：打开/复用命名 Task Space → 登录态检查 →
 *       按「唯一关键词」分组扫描（同关键词只扫一遍，商品分流给多个任务）→
 *       任务级过滤（规格硬匹配 + 价格区间）→ 去重 → 卖家审查漏斗 → 桌面弹窗 → 写日志
 *
 * 退出码约定：0 正常结束 / 1 运行错误 / 2 登录态或风控需要人工介入
 */

import fs from 'node:fs';
import path from 'node:path';
import { EgoAdapter, sleep, randomBetween } from './ego-adapter.js';
import { parseSnapshot, matchesSpec } from './parser.js';
import * as dedupe from './dedupe.js';
import * as desktop from './notify/desktop.js';

const ROOT = import.meta.dirname || path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

// ---- 日志器：logs/YYYY-MM-DD.log 按日期分文件 ----
function makeLogger() {
  const dir = path.join(ROOT, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, new Date().toISOString().slice(0, 10) + '.log');
  const write = (level, msg) => {
    const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
    try { fs.appendFileSync(file, line + '\n', 'utf8'); } catch (_) {}
    console.log(line);
  };
  return {
    i: m => write('INFO ', m),
    w: m => write('WARN ', m),
    e: (m, e) => write('ERROR', m + (e ? ' :: ' + (e.stack || e.message || e) : '')),
    file,
  };
}
const log = makeLogger();

function summarizeItem(it) {
  return `¥${it.price} ${it.title}`.slice(0, 80);
}

/**
 * 卖家背景审查：进详情页 → 拿昵称/主页链接 → 黑名单判定 → 进主页数在售同类。
 * 返回 { type: 'personal'|'merchant'|'unknown', nickname, sellerUrl, totalItems, sameItems }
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

async function main() {
  log.i(`================ 闲鱼盯梢 开轮 ================`);
  const adapter = new EgoAdapter(cfg, log);
  await adapter.openSpace();

  // 1. 登录态/风控检查（打开首页 → 语义快照关键词判定）
  await adapter.gotoHome();
  const state = await adapter.checkLoginState();
  if (!state.ok) {
    log.w('需要人工介入: ' + state.reason);
    await adapter.handOff(); // 按指南：登录墙/验证码 handOff 后结束本轮
    await desktop.toast('闲鱼盯梢：需要人工介入', [state.reason, '请在 ego lite 中完成登录/验证，然后运行 run.ps1 -Login 确认'], cfg.notify);
    process.exitCode = 2;
    return;
  }

  const stats = { pages: 0, fetched: 0, hits: 0, hitsPersonal: 0, errors: 0, filteredPrice: 0, filteredKeyword: 0, filteredSpec: 0, filteredSpecInc: 0, filteredSpecExc: 0 };
  const seen = dedupe.loadSeen(ROOT);
  const keywordTasks = cfg.tasks.filter(t => t.enabled && t.type === 'keyword');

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

  for (const [kw, tasks] of kwGroups) {
    const maxPages = Math.min(Math.max(...tasks.map(t => t.pages || 0), cfg.global.maxPages || 2), 3); // 风控：最多 3 页
    const scanned = [];
    const scannedIds = new Set();

    for (let page = 1; page <= maxPages; page++) {
      await sleep(randomBetween(cfg.global.randomDelayMs)); // 页面间 1–3 秒随机延迟
      try {
        if (page === 1) {
          await adapter.gotoSearch([kw], 1);
        } else {
          const nav = await adapter.gotoNextPage(); // 闲鱼网页版必须点击分页器翻页
          if (!nav.ok) { log.i(`kw=${kw} 第 ${page} 页不可达（${nav.reason}），本关键词结束`); break; }
        }
        let snap = await adapter.snapshotText();
        log.i(`kw=${kw} page=${page} 快照来源=${snap.source} 长度=${snap.text.length}`);

        let items = parseSnapshot(snap.text, cfg, { page });
        // 兜底：语义快照里没有商品链接时，从 DOM <a href> 提取
        if (items.length === 0) {
          snap = await adapter.domSnapshot();
          if (snap.text) {
            log.i(`kw=${kw} page=${page} 语义快照 0 命中，DOM 兜底提取 ${snap.text.split('\n').length} 行`);
            items = parseSnapshot(snap.text, cfg, { page });
          }
        }
        const before = items.length;
        items = items.filter(it => !scannedIds.has(it.itemId));
        items.forEach(it => scannedIds.add(it.itemId));
        stats.pages += 1;
        stats.fetched += items.length;

        // 翻页失效信号：点击下一页后内容完全没变
        if (page > 1 && before > 0 && items.length === 0) {
          log.w(`kw=${kw} 第 ${page} 页与之前内容重复，分页可能失效，停止本关键词`);
          break;
        }
        log.i(`kw=${kw} page=${page} 抓到商品 ${items.length} 个`);

        // 风控信号：首页即 0 商品 → 可能滑块/改版/登录失效
        if (items.length === 0 && page >= (cfg.risk.zeroItemsThreshold || 2)) {
          log.w(`kw=${kw} 连续 ${page} 页 0 商品，可能页面改版或触发风控，请人工检查`);
          await desktop.toast('闲鱼盯梢：抓取异常', [`「${kw}」连续 ${page} 页 0 商品，请人工检查`], cfg.notify);
          break;
        }

        // 全局过滤（一次统计）：价格下限（滤 ¥1 起拍占位） + 排除词（滤租赁等）
        const p1 = items.filter(it => it.price < minPriceGlobal).length;
        const p2 = items.filter(it => it.price >= minPriceGlobal && (excludeWords.some(w => (it.title || '').includes(w)))).length;
        stats.filteredPrice += p1;
        stats.filteredKeyword += p2;
        if (p1 + p2 > 0) {
          log.i(`kw=${kw} page=${page} 过滤：低于¥${minPriceGlobal} ${p1} 个，命中排除词 ${p2} 个`);
        }
        scanned.push(...items);
      } catch (e) {
        stats.errors += 1;
        log.e(`kw=${kw} page=${page} 抓取失败`, e);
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
  for (const task of keywordTasks) {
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
          await sleep(randomBetween(sc.checkDelayMs || [2000, 5000])); // 主页间 2–5 秒随机延迟
          // 同一轮里多个任务共享审查结果，不重复访问卖家主页
          let verdict = verdictCache.get(cand.itemId);
          if (!verdict) {
            verdict = await reviewSeller(adapter, cand, task, cfg);
            verdictCache.set(cand.itemId, verdict);
          }
          cand.seller = verdict;
          if (verdict.type === 'merchant') {
            log.i(`SKIP ${cand.itemId} ¥${cand.price} 判定=商家（${verdict.reason}）`);
          } else {
            log.i(`PASS ${cand.itemId} ¥${cand.price} 判定=${verdict.type === 'personal' ? '个人' : '未确认'}（${verdict.reason}）`);
            popItems.push(cand);
            stats.hitsPersonal += 1;
          }
        }
        // 最便宜的个人卖家：页面停在 ta 的商品详情页，方便用户立刻接管聊单
        const lastPersonal = [...popItems].sort((a, b) => a.price - b.price)[0];
        if (lastPersonal) {
          try { await adapter.goto(cfg.site.itemUrlTemplate.replace('{itemId}', lastPersonal.itemId)); } catch (_) {}
        }
      } else {
        popItems = fresh; // 未开启卖家审查：维持旧行为，全部弹窗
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
        if (!r.ok) log.e(`桌面通知发送失败(${r.via}): ${r.error}`);
        else log.i(`桌面通知已发送 via ${r.via}（任务=${task.id}${sc.enabled ? '，点击弹窗可直达最便宜商品' : ''}）`);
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
      }
    }
  }

  dedupe.saveSeen(ROOT, seen);
  log.i(`=========== 收轮 pages=${stats.pages} fetched=${stats.fetched} hit=${stats.hits} 个人=${stats.hitsPersonal} 滤低价=${stats.filteredPrice} 滤排除词=${stats.filteredKeyword} 规格拦截=${stats.filteredSpec}（缺必含=${stats.filteredSpecInc} 命中排除=${stats.filteredSpecExc}）err=${stats.errors} ===========`);
}

main().catch(e => {
  log.e('本轮运行 fatal', e);
  if (cfg.global.toastOnError) {
    desktop.toast('闲鱼盯梢：运行错误', [String((e && e.message) || e).slice(0, 160)], cfg.notify).catch(() => {});
  }
  process.exitCode = 1;
});
