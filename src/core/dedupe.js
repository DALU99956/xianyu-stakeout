'use strict';
/**
 * core/dedupe.js —— 去重记录（JSON 文件持久化）
 *
 * seen.json 结构：
 * { "version": 1, "savedAt": "ISO", "items": { "<itemId>": { itemId,title,price,taskId,firstSeenAt,lastNotifiedAt,... } } }
 *
 * 并发保护（2026-11-23 审查 P0-2）：
 * - loadSeen 记录磁盘 savedAt 快照（__diskSavedAt）；
 * - saveSeen 写前 CAS 比对：磁盘被其他入口（npm start 与 watch 并行等）写过 →
 *   以磁盘为底、内存条目覆盖后合并写，避免"后写者整体覆盖丢标记 → 商品重复通知"。
 */

import fs from 'node:fs';
import path from 'node:path';

const MAX_SEEN = 5000; // seen.json 容量上限，防止无限膨胀

function fresh() {
  return { version: 1, savedAt: null, items: {}, __diskSavedAt: null };
}

/** 读取去重档案；区分「首次运行（文件不存在）」与「文件损坏（重置并必须告警）」 */
function loadSeen(root, log) {
  const file = path.join(root, 'data', 'seen.json');
  if (!fs.existsSync(file)) return fresh();
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data.items || typeof data.items !== 'object') throw new Error('缺少 items 对象');
    data.__diskSavedAt = data.savedAt || null;
    return data;
  } catch (e) {
    // 5000 条历史一夜清零是大事，绝不允许静默
    const msg = `seen.json 损坏（${String(e.message || e).slice(0, 80)}），已重置为空档案 —— 本轮起所有商品将视为"新品"，可能出现一批重复通知`;
    if (log && typeof log.e === 'function') log.e(`⚠️ ${msg}`);
    else console.error('[dedupe] ' + msg);
    return fresh();
  }
}

/** 过滤出未通知过的商品（含批内去重：同一 itemId 在本轮多次出现只保留第一个） */
function filterNew(items, seen) {
  const batchSeen = new Set();
  return (items || []).filter(it => {
    if (!it || !it.itemId) return false;
    if (batchSeen.has(it.itemId)) return false;
    batchSeen.add(it.itemId);
    return !seen.items[it.itemId];
  });
}

/** 标记为已通知；extraFn(item) 返回要合并的附加字段（异常不中断整轮标记） */
function markNotified(items, seen, extraFn) {
  const now = new Date().toISOString();
  for (const it of items) {
    const prev = seen.items[it.itemId];
    let extra = {};
    if (typeof extraFn === 'function') {
      try { extra = extraFn(it) || {}; } catch (_) { extra = {}; }
      if (typeof extra !== 'object') extra = {};
    }
    seen.items[it.itemId] = {
      itemId: it.itemId,
      title: it.title,
      price: it.price,
      taskId: it.taskId || null,
      firstSeenAt: prev ? prev.firstSeenAt : now,
      lastNotifiedAt: now,
      ...extra,
    };
  }
}

/** 按 lastNotifiedAt 淘汰最旧，裁剪到 MAX_SEEN 条（原地修改 seen.items） */
function trimToCap(seen) {
  const entries = Object.values(seen.items);
  if (entries.length <= MAX_SEEN) return;
  entries.sort((a, b) => String(a.lastNotifiedAt).localeCompare(String(b.lastNotifiedAt)));
  const keep = entries.slice(entries.length - MAX_SEEN);
  seen.items = {};
  for (const e of keep) seen.items[e.itemId] = e;
}

/** 原子写入（tmp + rename + 失败清 tmp）+ CAS 并发合并（2026-11-23 审查 P0-2） */
function saveSeen(root, seen) {
  const file = path.join(root, 'data', 'seen.json');

  // CAS：自载入以来磁盘被其他进程写过 → 以磁盘为底、内存条目覆盖后合并
  let disk = null;
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d && d.items && typeof d.items === 'object') disk = d;
  } catch (_) { /* 磁盘不可读/不存在 → 无并发，直接写 */ }
  const diskSavedAt = (disk && disk.savedAt) || null;
  if (disk && diskSavedAt && diskSavedAt !== seen.__diskSavedAt) {
    const merged = { ...disk.items };
    for (const [id, it] of Object.entries(seen.items)) merged[id] = it;
    seen.items = merged;
    trimToCap(seen);
  }

  seen.savedAt = new Date().toISOString();
  delete seen.__diskSavedAt;

  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(tmp, JSON.stringify(seen, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) { /* 尽力清理 */ }
    throw e;
  }
}

export { loadSeen, filterNew, markNotified, saveSeen };
