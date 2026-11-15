'use strict';
/**
 * dedupe.js —— 去重记录（JSON 文件持久化）
 *
 * seen.json 结构：
 * {
 *   "version": 1,
 *   "items": {
 *     "<itemId>": { "itemId","title","price","taskId","firstSeenAt","lastNotifiedAt" }
 *   }
 * }
 *
 * 第二阶段扩展点（单品盯价）：recordPrice() 已实现但 MVP 不调用。
 * prices.json 结构：
 * { "version": 1, "items": { "<itemId>": [ { "price","checkedAt" } ] } }
 */

import fs from 'node:fs';
import path from 'node:path';

const MAX_SEEN = 5000; // seen.json 容量上限，防止无限膨胀

function loadSeen(root) {
  const file = path.join(root, 'data', 'seen.json');
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data.items || typeof data.items !== 'object') throw new Error('bad format');
    return data;
  } catch (_) {
    return { version: 1, items: {} };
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

/** 标记为已通知（写 firstSeenAt / lastNotifiedAt）；extraFn(item) 返回要合并的附加字段 */
function markNotified(items, seen, extraFn) {
  const now = new Date().toISOString();
  for (const it of items) {
    const prev = seen.items[it.itemId];
    seen.items[it.itemId] = {
      itemId: it.itemId,
      title: it.title,
      price: it.price,
      taskId: it.taskId || null,
      firstSeenAt: prev ? prev.firstSeenAt : now,
      lastNotifiedAt: now,
      ...((typeof extraFn === 'function' && extraFn(it)) || {}),
    };
  }
}

/** 原子写入（tmp + rename），并裁剪到 MAX_SEEN 条（按 lastNotifiedAt 淘汰最旧） */
function saveSeen(root, seen) {
  const file = path.join(root, 'data', 'seen.json');
  const entries = Object.values(seen.items);
  if (entries.length > MAX_SEEN) {
    entries.sort((a, b) => String(a.lastNotifiedAt).localeCompare(String(b.lastNotifiedAt)));
    const keep = entries.slice(entries.length - MAX_SEEN);
    seen.items = {};
    for (const e of keep) seen.items[e.itemId] = e;
  }
  seen.savedAt = new Date().toISOString();
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(seen, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// ===== 第二阶段：单品历史价格（MVP 不调用，预留） =====

function recordPrice(root, itemId, price) {
  const file = path.join(root, 'data', 'prices.json');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (_) { data = { version: 1, items: {} }; }
  if (!data.items[itemId]) data.items[itemId] = [];
  const hist = data.items[itemId];
  const last = hist[hist.length - 1];
  hist.push({ price, checkedAt: new Date().toISOString() });
  // 每个商品最多保留 200 条历史
  if (hist.length > 200) data.items[itemId] = hist.slice(hist.length - 200);
  void last;
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** 判断单品是否应通知：当前价 < targetPrice，或较上次记录价下降（第二阶段用） */
function shouldNotifyItem(root, itemId, currentPrice, targetPrice) {
  const file = path.join(root, 'data', 'prices.json');
  let hist = [];
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    hist = (data.items && data.items[itemId]) || [];
  } catch (_) { /* ignore */ }
  const lastPrice = hist.length ? hist[hist.length - 1].price : null;
  const hitTarget = targetPrice != null && currentPrice < targetPrice;
  const hitDrop = lastPrice != null && currentPrice < lastPrice;
  return { notify: hitTarget || hitDrop, hitTarget, hitDrop, lastPrice };
}

export { loadSeen, filterNew, markNotified, saveSeen, recordPrice, shouldNotifyItem };
